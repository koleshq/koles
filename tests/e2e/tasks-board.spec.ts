/**
 * Tasks — Board (L5b-3, plan §3, prototype tasks/Board.tsx): a card dragged into “In review” changes its status
 * in one batch — Maria sees it live — and ⌘Z brings it back; the order within a column survives a reload; “+” in a
 * column makes a task with that status; Done shows the last 14 days (“Show older”); density Lines, colour by field,
 * collapsed columns, the keyboard (←/→ ↑/↓, Space, pickers, ⌘-click → BulkBar); a saved view keeps its layout and how
 * the board is drawn (“Modified · Update view”); a scope over several projects has category columns.
 */
import { expect, test, type Page } from '@playwright/test';
import { EMAIL, login, newSession } from './auth.ts';
import { at, command, drag, entityData, freshKey, meId, projectId, shot } from './tasks-helpers.ts';

let alex: Page, maria: Page;
const KEY = freshKey('B');
let pid = '';
const S: Record<string, string> = {};
const ids: Record<string, string> = {};

const card = (p: Page, title: string) => p.locator(`[data-testid=board-card][data-title="${title}"]`);
const column = (p: Page, name: string) => p.locator(`[data-board-column][data-column-name="${name}"]`);
const titlesIn = (p: Page, name: string) => column(p, name).locator('[data-testid=board-card]').evaluateAll((els) => els.map((e) => e.getAttribute('data-title')));
const L3 = 'tasks-l5b3';

async function openBoard(p: Page) {
  await p.getByTestId(`tasks-nav-project-${KEY}`).click();
  await p.getByTestId('layout-board').click();
  await expect(p).toHaveURL(new RegExp(`/m/tasks/p/${KEY}/board`));
  await expect(p.getByTestId('board')).toBeVisible();
}
const settled = (p: Page) => expect(p.getByTestId('pending')).toHaveText('0', { timeout: 5000 });

test.beforeAll(async ({ browser }) => {
  ({ page: alex } = await newSession(browser, EMAIL.Alex));
  ({ page: maria } = await newSession(browser, EMAIL.Maria));
  for (const p of [alex, maria]) {
    await expect(p.getByTestId('conn')).toHaveText('online');
    await p.setViewportSize({ width: 1440, height: 900 });
  }
  await maria.evaluate(() => ((window as unknown as { __noReload: number }).__noReload = 1));
  await command(alex, 'tasks.project.create', { name: `Board ${KEY}`, key: KEY, preset: 'team' });
  await expect(alex.getByTestId(`tasks-nav-project-${KEY}`)).toBeVisible();
  pid = await projectId(alex, KEY);
  const wf = (await entityData<{ statuses: Array<{ id: string; name: string }> }>(alex, pid))!.statuses;
  for (const s of wf) S[s.name] = s.id;
  for (const [t, extra] of [
    ['Card alpha', { priority: 'urgent' }],
    ['Card beta', { priority: 'low' }],
    ['Card gamma', {}],
  ] as const)
    ids[t] = (await command<{ id: string }>(alex, 'tasks.task.create', { title: t, projectId: pid, statusId: S.Backlog, ...extra })).id;
  ids['Shipped'] = (await command<{ id: string }>(alex, 'tasks.task.create', { title: 'Shipped', projectId: pid, statusId: S['In progress'] })).id;
  await command(alex, 'tasks.task.update', { id: ids['Shipped'], statusId: S.Done });
});

test.afterAll(async () => {
  await alex.context().close();
  await maria.context().close();
});

test('a card dragged into “In review” changes its status in one batch; Maria sees it live; ⌘Z brings it back', async () => {
  await openBoard(alex);
  await openBoard(maria);
  await expect(alex.locator('[data-board-column]')).toHaveCount(6); // Backlog, To do, In progress, In review, Done + Cancelled at the end
  await expect(alex.locator('[data-board-column]').last()).toHaveAttribute('data-column-name', 'Cancelled');
  await expect(alex.locator('[data-board-column]').last()).toHaveAttribute('data-collapsed', 'true');
  await expect.poll(() => titlesIn(alex, 'Backlog')).toEqual(['Card alpha', 'Card beta', 'Card gamma']);
  await settled(alex);
  const batches: string[] = [];
  alex.on('request', (r) => r.url().includes('/v1/batch') && batches.push(r.url()));

  await drag(alex, await at(card(alex, 'Card alpha')), await at(column(alex, 'In review'), 0.5, 0.4), 20);
  await expect(column(alex, 'In review').locator('[data-title="Card alpha"]')).toBeVisible();
  await expect(alex.getByTestId('undo-toast')).toContainText(new RegExp(`^${KEY}-\\d+ → In review`));
  await expect(column(maria, 'In review').locator('[data-title="Card alpha"]')).toBeVisible({ timeout: 3000 });
  await expect.poll(async () => (await entityData<{ statusId: string }>(alex, ids['Card alpha']!))?.statusId).toBe(S['In review']);
  expect(batches).toHaveLength(1); // status and rank in one step of one batch
  await alex.getByTestId('board-scroll').evaluate((e) => (e.scrollLeft = 0)); // the drag auto-scrolled it towards In review
  await shot(alex, 'board-cards', L3);

  await settled(alex);
  await alex.keyboard.press('ControlOrMeta+z');
  await expect(alex.getByTestId('undo-toast')).toContainText('Undone');
  await expect(column(alex, 'Backlog').locator('[data-title="Card alpha"]')).toBeVisible();
  await expect(column(maria, 'Backlog').locator('[data-title="Card alpha"]')).toBeVisible({ timeout: 3000 });
  await expect.poll(() => titlesIn(alex, 'Backlog')).toEqual(['Card alpha', 'Card beta', 'Card gamma']);
});

test('dragging within a column changes the order; the order survives a reload', async () => {
  await settled(alex);
  // gamma onto the upper half of alpha → before it
  await drag(alex, await at(card(alex, 'Card gamma')), await at(card(alex, 'Card alpha'), 0.5, 0.15), 20);
  await expect.poll(() => titlesIn(alex, 'Backlog')).toEqual(['Card gamma', 'Card alpha', 'Card beta']);
  await expect(alex.getByTestId('undo-toast')).toContainText(new RegExp(`Moved ${KEY}-\\d+`));
  await expect.poll(() => titlesIn(maria, 'Backlog'), { timeout: 3000 }).toEqual(['Card gamma', 'Card alpha', 'Card beta']);
  await settled(alex);
  await alex.reload();
  await expect(alex.getByTestId('conn')).toHaveText('online');
  await expect.poll(() => titlesIn(alex, 'Backlog')).toEqual(['Card gamma', 'Card alpha', 'Card beta']);
  // gamma onto the lower half of beta → after it (the end)
  await drag(alex, await at(card(alex, 'Card gamma')), await at(card(alex, 'Card beta'), 0.5, 0.85), 20);
  await expect.poll(() => titlesIn(alex, 'Backlog')).toEqual(['Card alpha', 'Card beta', 'Card gamma']);
});

test('“+” in a column → quick add with that status (shown as a quiet chip)', async () => {
  await column(alex, 'In progress').getByTestId('column-add').click();
  await expect(alex.getByTestId('quick-add')).toBeVisible();
  await alex.getByTestId('quick-add-input').fill('Made in the column');
  await expect(alex.getByTestId('quick-add')).toContainText('In progress');
  await alex.getByTestId('quick-add-input').press('Enter');
  await expect(column(alex, 'In progress').locator('[data-title="Made in the column"]')).toBeVisible();
  const id = await card(alex, 'Made in the column').getAttribute('data-task-row');
  await expect.poll(async () => (await entityData<{ statusId: string }>(alex, id!))?.statusId).toBe(S['In progress']);
  await expect(column(maria, 'In progress').locator('[data-title="Made in the column"]')).toBeVisible({ timeout: 3000 });
});

test('Done shows the last 14 days: 20 days later the card is behind “Show older (1)”', async ({ browser }) => {
  await expect(column(alex, 'Done').locator('[data-title="Shipped"]')).toBeVisible();
  await expect(column(alex, 'Done')).toContainText('14 days');
  const ctx = await browser.newContext();
  const later = await ctx.newPage();
  await later.clock.setFixedTime(new Date(Date.now() + 20 * 86_400_000));
  await login(later, EMAIL.Alex);
  await expect(later.getByTestId('conn')).toHaveText('online');
  await later.setViewportSize({ width: 1440, height: 900 });
  await openBoard(later);
  await expect(column(later, 'Done').locator('[data-title="Shipped"]')).toHaveCount(0);
  await expect(column(later, 'Done').getByTestId('done-older')).toHaveText('Show older (1)');
  await column(later, 'Done').getByTestId('done-older').click();
  await expect(column(later, 'Done').locator('[data-title="Shipped"]')).toBeVisible();
  await ctx.close();
});

test('density Lines, colour by priority, a collapsed column; keys ←/→ ↑/↓, Space; ⌘-click two → BulkBar', async () => {
  await alex.getByTestId('density').locator('[data-density-opt=lines]').click();
  await expect(alex.getByTestId('board')).toHaveAttribute('data-density', 'lines');
  expect((await card(alex, 'Card alpha').boundingBox())!.height).toBeLessThan(34);
  await alex.getByTestId('card-color').selectOption('priority');
  await expect(card(alex, 'Card alpha')).toHaveAttribute('data-stripe', '#dc2626');
  await expect(card(alex, 'Card gamma')).not.toHaveAttribute('data-stripe');
  // collapse To do (empty) → a narrow column; the setting stays on reload (this device, this project)
  await column(alex, 'To do').hover();
  await column(alex, 'To do').getByTestId('column-collapse').click();
  await expect(column(alex, 'To do')).toHaveAttribute('data-collapsed', 'true');
  await shot(alex, 'board-lines', L3);
  await alex.reload();
  await expect(alex.getByTestId('board')).toHaveAttribute('data-density', 'lines');
  await expect(column(alex, 'To do')).toHaveAttribute('data-collapsed', 'true');
  await column(alex, 'To do').getByTestId('column-expand').click();
  await expect(column(alex, 'To do')).not.toHaveAttribute('data-collapsed', 'true');

  // keys: the cursor on alpha, → goes to the next non-empty column (In progress), ← back; ↓ within Backlog
  await card(alex, 'Card alpha').click();
  await expect(card(alex, 'Card alpha')).toHaveAttribute('data-cursor', 'true');
  await alex.keyboard.press('ArrowRight');
  await expect(card(alex, 'Made in the column')).toHaveAttribute('data-cursor', 'true');
  await alex.keyboard.press('ArrowLeft');
  await expect(card(alex, 'Card alpha')).toHaveAttribute('data-cursor', 'true');
  await alex.keyboard.press('ArrowDown');
  await expect(card(alex, 'Card beta')).toHaveAttribute('data-cursor', 'true');
  // S picks a status on the cursor card (the keyboard way to move it)
  await alex.keyboard.press('s');
  await alex.locator('[data-testid^=picker-] [data-pick]').filter({ hasText: 'In review' }).first().click();
  await expect(column(alex, 'In review').locator('[data-title="Card beta"]')).toBeVisible();
  // Space: done
  await card(alex, 'Card beta').click();
  await alex.keyboard.press(' ');
  await expect(column(alex, 'Done').locator('[data-title="Card beta"]')).toBeVisible();
  // ⌘-click two cards → the bulk bar
  await card(alex, 'Card alpha').click({ modifiers: ['ControlOrMeta'] });
  await card(alex, 'Card gamma').click({ modifiers: ['ControlOrMeta'] });
  await expect(alex.getByTestId('bulk-bar')).toBeVisible();
  await alex.keyboard.press('Escape');
  await expect(alex.getByTestId('bulk-bar')).toHaveCount(0);
  // back to Cards for the next files
  await alex.getByTestId('density').locator('[data-density-opt=cards]').click();
  await alex.getByTestId('card-color').selectOption('none');
});

test('a saved view keeps the layout and how the board is drawn: change → “Modified” → Update view → after a reload', async () => {
  await alex.getByTestId('save-view').click();
  await alex.getByTestId('save-view-name').fill(`Board view ${KEY}`);
  await alex.getByTestId('save-view-save').click();
  await expect(alex).toHaveURL(/\/m\/tasks\/v\/[0-9a-f-]{36}$/);
  await expect(alex.getByTestId('board')).toBeVisible();
  await expect(alex.getByTestId('view-modified')).toHaveCount(0);
  await alex.getByTestId('density').locator('[data-density-opt=compact]').click();
  await expect(alex.getByTestId('view-modified')).toBeVisible();
  await alex.getByTestId('view-update').click();
  await expect(alex.getByTestId('view-modified')).toHaveCount(0);
  // the calendar tab of the view: modified again; Update saves layout + mode
  await alex.getByTestId('layout-calendar').click();
  await expect(alex).toHaveURL(/l=calendar/);
  await expect(alex.getByTestId('calendar')).toBeVisible();
  await expect(alex.getByTestId('view-modified')).toBeVisible();
  await alex.locator('[data-cal-mode=week]').click();
  await alex.getByTestId('view-update').click();
  await expect(alex.getByTestId('view-modified')).toHaveCount(0);
  const viewId = alex.url().split('/v/')[1]!.split('?')[0]!;
  await expect.poll(async () => entityData<{ layout: string; board: Record<string, unknown> }>(alex, viewId)).toMatchObject({ layout: 'calendar', board: { density: 'compact', calendar: 'week' } });
  await settled(alex);
  await alex.goto(alex.url().split('?')[0]!);
  await expect(alex.getByTestId('calendar')).toHaveAttribute('data-mode', 'week');
  await alex.getByTestId('layout-board').click();
  await expect(alex.getByTestId('board')).toHaveAttribute('data-density', 'compact');
  await alex.getByTestId('view-reset').click();
  await expect(alex.getByTestId('calendar')).toBeVisible();
});

test('a scope over several projects (a view of My tasks) has the category columns; a drop sets the category', async () => {
  const { id } = await command<{ id: string }>(alex, 'tasks.view.create', { name: `Mine board ${KEY}`, scope: 'mine', layout: 'board' });
  const mine = (await command<{ id: string }>(alex, 'tasks.task.create', { title: `Mine to start ${KEY}`, assigneeId: await meId(alex), projectId: pid })).id;
  await alex.getByTestId(`tasks-nav-view-${id}`).click();
  await expect(alex.getByTestId('board')).toHaveAttribute('data-columns', 'categories');
  await expect(alex.locator('[data-board-column]').first()).toHaveAttribute('data-column-name', 'To do');
  const c = alex.locator(`[data-testid=board-card][data-task-row="${mine}"]`);
  await expect(c).toBeVisible();
  await expect(c.getByTestId('card-project')).toContainText(`Board ${KEY}`);
  await c.scrollIntoViewIfNeeded(); // the space has many tasks of Alex's by now: the card may be down the column
  await drag(alex, await at(c), await at(column(alex, 'In progress'), 0.5, 0.4), 20);
  await expect(column(alex, 'In progress').locator(`[data-task-row="${mine}"]`)).toBeVisible();
  await expect.poll(async () => (await entityData<{ category: string; statusId: string }>(alex, mine))?.statusId).toBe(S['In progress']);
});
