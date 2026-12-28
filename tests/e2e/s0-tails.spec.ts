/**
 * Хвосты батча (S0): a reminder goes off while Messages is on screen — the tasks
 * module's `background` announces it (toast + Open → the task's page); the side panels of the tasks views (Backlog of
 * the Cycle view, Unscheduled of the Calendar) are part of the layout at 1024 px — the board / grid shrinks and scrolls,
 * the panel never covers it; at 1440 px they look as before.
 *
 * KOLES_SHOTS=1 writes the screenshots to test-results/shots/tails/.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';
import { at, command, drag, freshKey, projectId, SPACE } from './tasks-helpers.ts';

const SHOTS = process.env.KOLES_SHOTS ? 'test-results/shots/tails' : null;
const shot = async (p: Page, name: string) => SHOTS && (await p.screenshot({ path: `${SHOTS}/${name}.png` }));
let alex: Page;
const KEY = freshKey('R');
const DEV = freshKey('D');
let pid = '';
let dev = '';

test.beforeAll(async ({ browser }) => {
  ({ page: alex } = await newSession(browser, EMAIL.Alex));
  await expect(alex.getByTestId('conn')).toHaveText('online');
  await command(alex, 'tasks.project.create', { name: `Tails ${KEY}`, key: KEY, preset: 'simple' });
  await command(alex, 'tasks.project.create', { name: `Tails dev ${DEV}`, key: DEV, preset: 'development' });
  await expect(alex.getByTestId(`tasks-nav-project-${DEV}`)).toBeVisible();
  pid = await projectId(alex, KEY);
  dev = await projectId(alex, DEV);
});

test.afterAll(async () => {
  await alex.context().close();
});

const box = async (l: Locator) => (await l.boundingBox())!;

test('a reminder goes off while Messages is open → the toast is there; Open leads to the task', async () => {
  test.setTimeout(180_000);
  const { id } = await command<{ id: string }>(alex, 'tasks.task.create', { title: 'Renew the domain', projectId: pid });
  await alex.getByTestId('nav-messenger').click();
  await expect(alex).toHaveURL(/\/m\/messenger/);
  // due already: the job `remind` (every minute, the system actor) fires it and the sync stream brings `firedAt`
  await command(alex, 'tasks.reminder.create', { taskId: id, remindAt: new Date(Date.now() - 60_000).toISOString() });
  const toast = alex.getByTestId('reminder-toast');
  await expect(toast).toContainText('Reminder: Renew the domain', { timeout: 150_000 });
  await expect(alex).toHaveURL(/\/m\/messenger/); // nothing navigated: the tasks screen was never opened
  await shot(alex, 'reminder-on-messages');
  await toast.getByRole('button', { name: 'Open' }).click();
  await expect(alex).toHaveURL(new RegExp(`/m/tasks/t/${KEY}-1`));
  await expect(alex.getByTestId('reminder-toast')).toHaveCount(0);
});

/** The panel sits right of `content`, inside the window, and whatever is at its centre belongs to it. */
async function besides(p: Page, content: Locator, panel: Locator) {
  const c = await box(content);
  const b = await box(panel);
  const vw = p.viewportSize()!.width;
  expect(c.x + c.width).toBeLessThanOrEqual(b.x + 1);
  expect(b.x + b.width).toBeLessThanOrEqual(vw + 1);
  const hit = await panel.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const top = document.elementFromPoint(r.x + r.width / 2, r.y + Math.min(r.height / 2, 120));
    return !!top && el.contains(top);
  });
  expect(hit).toBe(true);
}

test('the Backlog panel of the Cycle view is part of the layout at 1024 px: the board shrinks and scrolls; 1440 px as before', async () => {
  const statuses = await alex.evaluate((id) => (window.__koles!.store.visible().get(id)?.data.statuses ?? []) as Array<{ id: string; name: string }>, dev);
  const cycle = await alex.evaluate(async (devId) => {
    const store = window.__koles!.store;
    for (let i = 0; i < 50; i++) {
      const p = store.visible().get(devId);
      const cad = p?.data.cadenceId;
      const c = [...store.visible()].find(([, e]) => e.type === 'tasks.cycle' && e.data.cadenceId === cad && e.data.number === 1);
      if (c) return c[0];
      await new Promise((r) => setTimeout(r, 100));
    }
    return null;
  }, dev);
  expect(cycle).not.toBeNull();
  const people = ((await (await alex.request.get('/v1/me', { headers: SPACE })).json()) as { members: Array<{ id: string }> }).members.map((m) => m.id);
  for (const [i, s] of statuses.entries()) {
    const input = { projectId: dev, statusId: s.id, cycleId: cycle, estimate: [1, 2, 3, 5, 8, 13][i % 6] };
    await command(alex, 'tasks.task.create', { ...input, title: `In ${s.name}`, assigneeId: people[0] });
    await command(alex, 'tasks.task.create', { ...input, title: `Also in ${s.name}`, assigneeId: people[1] ?? people[0] });
  }
  await command(alex, 'tasks.task.create', { title: 'Waiting in the backlog', projectId: dev, estimate: 2 });

  await alex.setViewportSize({ width: 1024, height: 768 });
  await alex.getByTestId(`tasks-nav-project-${DEV}`).click();
  await alex.getByTestId('layout-cycle').click();
  await expect(alex).toHaveURL(new RegExp(`/m/tasks/p/${DEV}/cycle`));
  const view = alex.getByTestId('cycle-view');
  if ((await alex.getByTestId('cycle-backlog').count()) === 0) await alex.getByTestId('toggle-backlog').click();
  const panel = alex.getByTestId('cycle-backlog');
  await expect(panel.locator('text=Waiting in the backlog')).toBeVisible();
  const board = view.getByTestId('board');
  await besides(alex, board, panel);
  const columns = board.locator('[data-board-column]');
  const scroller = columns.first().locator('xpath=ancestor::*[contains(@class,"overflow-x-auto") or contains(@class,"overflow-auto")][1]');
  const scroll = await scroller.evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth }));
  expect(scroll.sw).toBeGreaterThan(scroll.cw); // the board scrolls sideways instead of running under the panel
  await shot(alex, 'cycle-backlog-1024');
  await scroller.evaluate((el) => el.scrollTo({ left: el.scrollWidth }));
  const last = await box(columns.last());
  expect(last.x + last.width).toBeLessThanOrEqual((await box(panel)).x + 1); // the last column comes fully into view
  await shot(alex, 'cycle-backlog-1024-scrolled');
  expect((await box(panel)).width).toBeLessThan(250); // narrower below 1280 px

  // drag and drop still work at 1024: the panel → the first column plans the card; the card → the panel takes it out
  await scroller.evaluate((el) => el.scrollTo({ left: 0 }));
  await expect(alex.getByTestId('pending')).toHaveText('0', { timeout: 5000 });
  const todo = columns.first();
  await drag(alex, await at(panel.locator('text=Waiting in the backlog')), await at(todo, 0.5, 0.6), 20);
  await expect(todo.locator('[data-title="Waiting in the backlog"]')).toBeVisible();
  await expect(alex.getByTestId('undo-toast')).toContainText(/^Moved \w+-\d+ to Cycle 1/);
  await expect(alex.getByTestId('pending')).toHaveText('0', { timeout: 5000 });
  await drag(alex, await at(todo.locator('[data-title="Waiting in the backlog"]')), await at(panel, 0.5, 0.6), 20);
  await expect(panel.locator('text=Waiting in the backlog')).toBeVisible();
  await expect(alex.getByTestId('undo-toast')).toContainText(/^Moved \w+-\d+ to the backlog/);

  await alex.setViewportSize({ width: 1440, height: 900 });
  await scroller.evaluate((el) => el.scrollTo({ left: 0 }));
  await besides(alex, board, panel);
  expect((await box(panel)).width).toBeGreaterThanOrEqual(270);
  await shot(alex, 'cycle-backlog-1440');
});

test('Unscheduled of the Calendar is part of the layout at 1024 px; 1440 px as before', async () => {
  await command(alex, 'tasks.task.create', { title: 'No dates yet', projectId: pid });
  await alex.setViewportSize({ width: 1024, height: 768 });
  await alex.getByTestId(`tasks-nav-project-${KEY}`).click();
  await alex.getByTestId('layout-calendar').click();
  await expect(alex.getByTestId('calendar')).toBeVisible();
  const panel = alex.getByTestId('unscheduled');
  if ((await panel.getAttribute('data-open')) !== 'true') await panel.getByRole('button').first().click();
  await expect(panel).toHaveAttribute('data-open', 'true');
  await expect(panel.locator('text=No dates yet')).toBeVisible();
  const grid = alex.locator('[data-testid=cal-day]').last();
  await besides(alex, grid, panel);
  await shot(alex, 'calendar-unscheduled-1024');
  await alex.setViewportSize({ width: 1440, height: 900 });
  await besides(alex, grid, panel);
  await shot(alex, 'calendar-unscheduled-1440');
});

test('the attachments panel of a row and the Files of the task page fit at 1024 px', async () => {
  await alex.setViewportSize({ width: 1024, height: 768 });
  await alex.getByTestId(`tasks-nav-project-${KEY}`).click();
  await alex.getByTestId('layout-list').click();
  const r = alex.locator('[data-testid=task-row][data-title="Renew the domain"]');
  await r.hover();
  await r.getByTestId('task-attachments-toggle').click();
  const files = alex.getByTestId('task-attachments');
  await expect(files).toBeVisible();
  const vw = 1024;
  const fb = await box(files);
  expect(fb.x + fb.width).toBeLessThanOrEqual(vw + 1);
  await shot(alex, 'row-attachments-1024');
  await r.getByTestId('task-attachments-toggle').click();
  await alex.goto(alex.url().replace(/\/p\/[^/]+\/list.*$/, `/t/${KEY}-1`));
  const section = alex.getByText('Files', { exact: true });
  await expect(section).toBeVisible();
  const sb = await box(section.locator('xpath=ancestor::section[1]'));
  expect(sb.x + sb.width).toBeLessThanOrEqual(vw + 1);
  await shot(alex, 'taskpage-files-1024');
  await alex.setViewportSize({ width: 1440, height: 900 });
  await shot(alex, 'taskpage-files-1440');
});
