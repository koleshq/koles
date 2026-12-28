/**
 * Tasks — the personal screens (L5b-1, prototype tasks/Screens.tsx): Today (a missed Deadline is its own red
 * section, a missed When is not red), Upcoming (drag a task onto Thursday = When), Trash (a task with two subtasks is
 * one row; Restore brings back all three), Templates (“Bug report” → a task with its subtasks), a task's own address
 * `t/KEY`, the date picker's natural input, and reminders: the job `remind` fires → a toast and a browser notification.
 *
 * KOLES_SHOTS=1 also writes the screenshots of the self-check to test-results/shots/tasks-l5b1/.
 */
import { expect, test, type Page } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';
import { focusRow, openProject, openScreen, row } from './tasks-helpers.ts';

const SPACE = { 'x-koles-space': 'acme' };
const SHOTS = process.env.KOLES_SHOTS ? 'test-results/shots/tasks-l5b1' : null;
let alex: Page, maria: Page;
let me = '';
let project = '';
const KEY = `S${Math.random().toString(36).slice(2, 5).toUpperCase().replace(/[^A-Z]/g, 'X')}`;

async function command(p: Page, name: string, input: Record<string, unknown>) {
  const r = await p.request.post(`/v1/commands/${name}`, { headers: SPACE, data: { input } });
  expect(r.ok(), `${name}: ${await r.text()}`).toBe(true);
}
/** A calendar day relative to today in the browser's (= the test machine's) time zone. */
const day = (n: number) => {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const shot = async (p: Page, name: string) => SHOTS && (await p.screenshot({ path: `${SHOTS}/${name}.png` }));

test.beforeAll(async ({ browser }) => {
  // the browser records notifications instead of showing them (and says it may)
  const { page, ctx } = await newSession(browser, EMAIL.Alex);
  alex = page;
  await ctx.addInitScript(() => {
    const w = window as unknown as { __notes: string[]; __asked: number; Notification: unknown };
    w.__notes = [];
    w.__asked = 0;
    class FakeNotification extends EventTarget {
      static permission: NotificationPermission = 'default';
      static requestPermission() {
        w.__asked++;
        FakeNotification.permission = 'granted';
        return Promise.resolve('granted' as NotificationPermission);
      }
      constructor(title: string) {
        super();
        w.__notes.push(title);
      }
    }
    w.Notification = FakeNotification;
  });
  await alex.reload();
  await alex.setViewportSize({ width: 1280, height: 860 });
  ({ page: maria } = await newSession(browser, EMAIL.Maria));
  await expect(alex.getByTestId('conn')).toHaveText('online');
  me = ((await (await alex.request.get('/v1/me', { headers: SPACE })).json()) as { account: { id: string } }).account.id;
  project = crypto.randomUUID();
  await command(alex, 'tasks.project.create', { id: project, name: `Screens Lab ${KEY}`, key: KEY, preset: 'simple' });
});

test('(d) Today: a missed Deadline is in the red “Overdue deadlines”; a missed When rolls into Today without red', async () => {
  await command(alex, 'tasks.task.create', { title: 'Missed the deadline', projectId: project, assigneeId: me, dueOn: day(-2) });
  await command(alex, 'tasks.task.create', { title: 'Planned for yesterday', projectId: project, assigneeId: me, startOn: day(-1) });
  await command(alex, 'tasks.task.create', { title: 'Someone else’s deadline', projectId: project, dueOn: day(-2) });
  await openScreen(alex, 'today');
  const overdue = alex.getByTestId('today-overdue');
  await expect(overdue.getByTestId('overdue-header')).toHaveClass(/text-red-600/);
  await expect(row(alex, 'Missed the deadline')).toBeVisible();
  await expect(overdue.locator('[data-title="Missed the deadline"]')).toBeVisible();
  await expect(row(alex, 'Missed the deadline').locator('[data-deadline]')).toHaveAttribute('data-tone', 'overdue');
  await expect(row(alex, 'Missed the deadline').locator('[data-deadline]')).toHaveClass(/text-red-600/);

  const late = alex.getByTestId('today-list').locator('[data-title="Planned for yesterday"]');
  await expect(late).toBeVisible();
  await expect(overdue.locator('[data-title="Planned for yesterday"]')).toHaveCount(0);
  await expect(late.locator('[data-when]')).toHaveText('Yesterday');
  await expect(late.locator('[data-when]')).not.toHaveClass(/red/); // When is never red
  await expect(row(alex, 'Someone else’s deadline')).toHaveCount(0); // not mine
  await shot(alex, 'today');
});

test('(e) Upcoming: dragging a task onto Thursday plans it (When) for that day', async () => {
  await command(alex, 'tasks.task.create', { title: 'Move me to Thursday', projectId: project, assigneeId: me, startOn: day(0) });
  await openScreen(alex, 'upcoming');
  // the next Thursday that is not today (1…7 days ahead)
  const n = ((4 - new Date().getDay() + 7) % 7) || 7;
  const thu = day(n);
  const target = alex.locator(`[data-testid=upcoming-day][data-day="${thu}"]`);
  await expect(target).toContainText('Thursday');
  const src = row(alex, 'Move me to Thursday');
  await expect(src).toBeVisible();
  const from = (await src.boundingBox())!;
  await target.scrollIntoViewIfNeeded();
  const to = (await target.boundingBox())!;
  await alex.mouse.move(from.x + 300, from.y + from.height / 2);
  await alex.mouse.down();
  const steps = 15;
  for (let i = 1; i <= steps; i++) await alex.mouse.move(from.x + 300, from.y + from.height / 2 + ((to.y + 14 - (from.y + from.height / 2)) * i) / steps);
  await expect(alex.getByTestId('drag-overlay')).toContainText('Move me to Thursday');
  await expect(target).toContainText('drop to plan it for this day');
  await shot(alex, 'upcoming-drag');
  await alex.mouse.up();
  await expect(target.locator('[data-title="Move me to Thursday"]')).toBeVisible();
  await expect(row(alex, 'Move me to Thursday').locator('[data-when]')).toHaveAttribute('data-when', thu);
  await expect(alex.getByTestId('undo-toast')).toContainText('When');
  await shot(alex, 'upcoming');
  // the “+” of a day: a task planned on that day
  await target.getByTestId('day-add').click();
  // (the quick add reads dates: “Added on Thursday” would be “Added” planned for Thursday — here the day comes from the “+”)
  await alex.getByTestId('day-add-input').fill('Added with the plus');
  await alex.getByTestId('day-add-input').press('Enter');
  await expect(target.locator('[data-title="Added with the plus"]')).toBeVisible();
});

test('(f) Trash: a task with two subtasks is one row; Restore brings all three back', async () => {
  const parent = crypto.randomUUID();
  await command(alex, 'tasks.task.create', { id: parent, title: 'Trash parent', projectId: project });
  await command(alex, 'tasks.task.create', { title: 'Trash child one', parentId: parent });
  await command(alex, 'tasks.task.create', { title: 'Trash child two', parentId: parent });
  await openProject(alex, KEY);
  await expect(row(alex, 'Trash parent').getByTestId('subtask-count')).toHaveText('0/2');
  await focusRow(alex, 'Trash parent');
  await alex.keyboard.press('Backspace');
  await expect(row(alex, 'Trash parent')).toHaveCount(0);
  await expect(alex.getByTestId('undo-toast')).toContainText('Moved to Trash');

  await openScreen(alex, 'trash');
  const trashed = alex.locator('[data-testid=trash-row][data-title="Trash parent"]');
  await expect(trashed).toHaveCount(1);
  await expect(alex.locator('[data-testid=trash-row][data-title^="Trash child"]')).toHaveCount(0);
  await expect(trashed.getByTestId('trash-subtasks')).toHaveText('+ 2 subtasks');
  await expect(trashed.getByTestId('trash-left')).toContainText('30d left');
  await shot(alex, 'trash');
  await trashed.getByTestId('trash-restore').click();
  await expect(trashed).toHaveCount(0, { timeout: 5000 });

  await openProject(alex, KEY);
  await row(alex, 'Trash parent').getByTestId('row-expand').click();
  for (const t of ['Trash parent', 'Trash child one', 'Trash child two']) await expect(row(alex, t)).toBeVisible();
});

test('(g) Templates: “Bug report” → Use template → the task and its three subtasks in Web', async () => {
  await openScreen(alex, 'templates');
  const tp = alex.locator('[data-testid=template][data-name="Bug report"]');
  await expect(tp).toContainText('Verify on staging');
  await tp.getByTestId('template-use').click();
  await expect(alex).toHaveURL(/\/p\/WEB\/list$/);
  const root = row(alex, 'Bug:');
  await expect(root).toBeVisible();
  await expect(root.getByTestId('subtask-count')).toHaveText('0/3', { timeout: 5000 });
  await root.getByTestId('row-expand').click();
  for (const t of ['Reproduce', 'Fix', 'Verify on staging']) await expect(row(alex, t)).toBeVisible();
  await expect(row(maria, 'Bug:')).toHaveCount(0); // Maria is elsewhere; the task is Web's, she would see it there
  await openProject(maria, 'WEB');
  await expect(row(maria, 'Bug:')).toBeVisible({ timeout: 3000 });
});

test('t/KEY: Enter opens the task at its address; an unknown key says so', async () => {
  await openProject(alex, 'WEB');
  await focusRow(alex, 'Migrate the blog to the new CMS');
  await alex.keyboard.press('Enter');
  await expect(alex).toHaveURL(/\/m\/tasks\/t\/WEB-\d+$/);
  await expect(alex.getByTestId('task-page-title')).toHaveText('Migrate the blog to the new CMS');
  // an old key (the task moved to another project) opens the task and the address becomes its new key
  const moved = crypto.randomUUID();
  await command(alex, 'tasks.task.create', { id: moved, title: 'Moved across projects', projectId: project });
  await openProject(alex, KEY);
  const oldKey = await row(alex, 'Moved across projects').getAttribute('data-key');
  await command(alex, 'tasks.task.update', { id: moved, projectId: (await alex.evaluate(() => [...(window as unknown as { __koles: { store: { visible(): Map<string, { type: string; data: { key?: string } }> } } }).__koles.store.visible()].find(([, e]) => e.type === 'tasks.project' && e.data.key === 'WEB')![0])) });
  await expect(row(alex, 'Moved across projects')).toHaveCount(0, { timeout: 3000 });
  await alex.goto(`/acme/m/tasks/t/${oldKey}`);
  await expect(alex.getByTestId('task-page-title')).toHaveText('Moved across projects');
  await expect(alex).toHaveURL(/\/m\/tasks\/t\/WEB-\d+$/);
  await alex.goto('/acme/m/tasks/t/WEB-9999');
  await expect(alex.getByTestId('task-page-missing')).toContainText('No task WEB-9999');
  await alex.goBack();
  await expect(alex.getByTestId('task-page-title')).toHaveText('Moved across projects');
});

test('date picker: “fri at 3pm” reads as Friday 15:00; the BulkBar over three rows', async () => {
  await openProject(alex, KEY);
  await alex.getByTestId('task-input').fill('Pick a date for me');
  await alex.getByTestId('task-input').press('Enter');
  await focusRow(alex, 'Pick a date for me');
  await alex.keyboard.press('w');
  await alex.getByTestId('when-input').fill('fri at 3pm');
  await expect(alex.getByTestId('when-parsed')).toContainText('at 15:00 · Fri');
  await shot(alex, 'date-picker');
  await alex.keyboard.press('Enter');
  await expect(row(alex, 'Pick a date for me').locator('[data-when]')).toContainText('15:00');
  const n = ((5 - new Date().getDay() + 7) % 7) || 7;
  await expect(row(alex, 'Pick a date for me').locator('[data-when]')).toHaveAttribute('data-when', day(n));

  await focusRow(alex, 'Pick a date for me');
  await alex.keyboard.press('Shift+ArrowUp');
  await alex.keyboard.press('Shift+ArrowUp');
  await expect(alex.getByTestId('bulk-bar')).toBeVisible();
  await shot(alex, 'bulkbar');
  await alex.getByTestId('bulk-bar').locator('[data-bulk=deadline]').click();
  await alex.getByTestId('deadline-picker').locator('[data-preset=Tomorrow]').click();
  await expect(alex.getByTestId('undo-toast')).toContainText('3 tasks → Deadline');
  await expect(alex.locator('[data-testid=task-row][aria-selected=true] [data-deadline]')).toHaveCount(3);
  await alex.keyboard.press('Escape');
});

test('(i) reminders: “Remind me” asks for notifications; a reminder that is due fires → a toast and a notification', async () => {
  test.setTimeout(180_000);
  await openProject(alex, KEY);
  await alex.getByTestId('task-input').fill('Call the insurer');
  await alex.getByTestId('task-input').press('Enter');
  await focusRow(alex, 'Call the insurer');
  await alex.keyboard.press('h');
  await alex.getByTestId('remind-picker').locator('[data-preset=tomorrow]').click();
  await expect(row(alex, 'Call the insurer').getByTestId('row-reminder')).toBeVisible();
  expect(await alex.evaluate(() => (window as unknown as { __asked: number }).__asked)).toBe(1); // asked on the person's action only

  // a reminder that is already due: the job `remind` (every minute, the system actor) fires it
  const task = await row(alex, 'Call the insurer').getAttribute('data-task-row');
  await command(alex, 'tasks.reminder.create', { taskId: task, remindAt: new Date(Date.now() - 60_000).toISOString() });
  await expect(alex.getByTestId('reminder-toast')).toContainText('Reminder: Call the insurer', { timeout: 150_000 });
  expect(await alex.evaluate(() => (window as unknown as { __notes: string[] }).__notes)).toContain('Reminder: Call the insurer');
  await expect(row(alex, 'Call the insurer').getByTestId('row-reminder')).toBeVisible(); // tomorrow's is still pending
});

test('self-check screenshots: the Web list (expanded), with a picker', async () => {
  test.skip(!SHOTS, 'KOLES_SHOTS=1 only');
  await openProject(alex, 'WEB');
  await row(alex, 'Launch the new website').getByTestId('row-expand').click();
  await focusRow(alex, 'Fix the signup form on Safari');
  await shot(alex, 'list-web');
  await alex.keyboard.press('s');
  await shot(alex, 'status-picker');
  await alex.keyboard.press('Escape');
  await openScreen(alex, 'mine');
  await shot(alex, 'mine');
  await openScreen(alex, 'templates');
  await shot(alex, 'templates');
});

// the tabs of this file stop listening once it is done (all files run in one worker)
test.afterAll(async () => {
  for (const p of [alex, maria]) await p?.context().close();
});
