/**
 * Tasks — the List (L5b-1, prototype tasks/TaskList.tsx): the subtask tree and the flat filtered list with
 * crumbs, Space → Done and “Show completed”, a keyboard bulk change (⇧↓ ×2, P, 1) as one batch with one toast and one
 * ⌘Z — live for the second person too —, a repeating task, reordering by drag that survives a reload, and the palette
 * (Go to, an action on the selection). Two people: Alex acts, Maria watches without reloading.
 */
import { expect, test, type Page } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';
import { focusRow, openProject, row } from './tasks-helpers.ts';

const SPACE = { 'x-koles-space': 'acme' };
let alex: Page, maria: Page;
let project = '';
/** a fresh key per run of the file (a retry after a failure makes its own project) */
const KEY = `K${Math.random().toString(36).slice(2, 5).toUpperCase().replace(/[^A-Z]/g, 'X')}`;

async function command(p: Page, name: string, input: Record<string, unknown>) {
  const r = await p.request.post(`/v1/commands/${name}`, { headers: SPACE, data: { input } });
  expect(r.ok(), `${name}: ${await r.text()}`).toBe(true);
  return r.json() as Promise<unknown>;
}
const titles = (p: Page) => p.locator('[data-testid=project-list] [data-testid=task-row]').evaluateAll((els) => els.map((e) => e.getAttribute('data-title')));

test.beforeAll(async ({ browser }) => {
  ({ page: alex } = await newSession(browser, EMAIL.Alex));
  ({ page: maria } = await newSession(browser, EMAIL.Maria));
  // a project of its own (simple workflow) so the scenarios below do not depend on the demo data
  project = crypto.randomUUID();
  await command(alex, 'tasks.project.create', { id: project, name: `Keys Lab ${KEY}`, key: KEY, preset: 'simple' });
  for (const p of [alex, maria]) {
    await expect(p.getByTestId('conn')).toHaveText('online');
    await p.setViewportSize({ width: 1280, height: 860 });
  }
  await maria.evaluate(() => ((window as unknown as { __noReload: number }).__noReload = 1));
});

test('(a) a project is a subtask tree; a text filter makes it flat, subtasks with their parent as a crumb', async () => {
  await openProject(alex, 'WEB');
  const launch = row(alex, 'Launch the new website');
  await expect(launch.getByTestId('subtask-count')).toHaveText('0/2');
  await expect(launch.getByTestId('blocked-by')).toContainText('WEB-5'); // the Safari fix blocks the launch
  await expect(row(alex, 'Write the landing copy')).toHaveCount(0); // folded
  await launch.getByTestId('row-expand').click();
  await expect(row(alex, 'Write the landing copy')).toBeVisible();
  await row(alex, 'Set up analytics').getByTestId('row-expand').click();
  await expect(row(alex, 'Define the signup events')).toBeVisible(); // the third level
  await expect(row(alex, 'Define the signup events').getByTestId('row-crumb')).toHaveCount(0); // a tree has no crumbs

  await alex.getByTestId('list-filter').fill('signup');
  await expect(alex).toHaveURL(/\/p\/WEB\/list\?q=signup$/);
  await expect.poll(() => titles(alex)).toEqual(expect.arrayContaining(['Define the signup events', 'Fix the signup form on Safari']));
  expect(await titles(alex)).toHaveLength(2);
  await expect(row(alex, 'Define the signup events').getByTestId('row-crumb')).toHaveText('Set up analytics ›');
  await expect(alex.getByTestId('row-expand')).toHaveCount(0); // flat
  await alex.getByTestId('list-filter').fill('');
  await expect(alex).toHaveURL(/\/p\/WEB\/list$/);
  await expect(row(alex, 'Migrate the blog to the new CMS')).toBeVisible();
});

test('(b) Space marks the cursor task done: it leaves the list, “Show completed (1)” brings it back', async () => {
  await openProject(alex, KEY);
  await openProject(maria, KEY);
  await alex.getByTestId('task-input').fill('Ship the release notes');
  await alex.getByTestId('task-input').press('Enter');
  await expect(row(maria, 'Ship the release notes')).toBeVisible({ timeout: 3000 });
  await focusRow(alex, 'Ship the release notes');
  await alex.keyboard.press(' ');
  await expect(row(alex, 'Ship the release notes')).toHaveCount(0);
  await expect(alex.getByTestId('toggle-completed')).toHaveText('Show completed (1)');
  await expect(alex.getByTestId('undo-toast')).toContainText(new RegExp(`^Completed ${KEY}-\\d+`));
  await expect(maria.getByTestId('toggle-completed')).toHaveText('Show completed (1)', { timeout: 3000 });
  await alex.getByTestId('toggle-completed').click();
  await expect(row(alex, 'Ship the release notes')).toHaveAttribute('data-category', 'done');
  await alex.getByTestId('toggle-completed').click();
});

test('(c) ⇧↓ ×2, P, 1 → three tasks Urgent in one batch with one toast; ⌘Z undoes all three — for Maria too', async () => {
  for (const t of ['Bulk one', 'Bulk two', 'Bulk three']) {
    await alex.getByTestId('task-input').fill(t);
    await alex.getByTestId('task-input').press('Enter');
  }
  for (const t of ['Bulk one', 'Bulk two', 'Bulk three']) await expect(row(maria, t)).toBeVisible({ timeout: 3000 });
  const batches: string[] = [];
  alex.on('request', (r) => r.method() === 'POST' && /\/v1\/(batch|commands\/)/.test(new URL(r.url()).pathname) && batches.push(new URL(r.url()).pathname));

  await focusRow(alex, 'Bulk one');
  await alex.keyboard.press('Shift+ArrowDown');
  await alex.keyboard.press('Shift+ArrowDown');
  await expect(alex.getByTestId('bulk-count')).toHaveText('3 selected');
  await alex.keyboard.press('p');
  await expect(alex.getByTestId('picker-priority')).toBeVisible();
  await alex.keyboard.press('1');
  await expect(alex.getByTestId('picker-priority')).toHaveCount(0);
  for (const t of ['Bulk one', 'Bulk two', 'Bulk three']) {
    await expect(row(alex, t).locator('[data-priority=urgent]')).toBeVisible();
    await expect(row(maria, t).locator('[data-priority=urgent]')).toBeVisible({ timeout: 3000 });
  }
  await expect(alex.getByTestId('undo-toast')).toHaveCount(1);
  await expect(alex.getByTestId('undo-toast')).toContainText('3 tasks → Urgent');
  await expect.poll(() => batches).toEqual(['/v1/batch']); // one transaction

  await alex.keyboard.press('ControlOrMeta+z');
  await expect(alex.getByTestId('undo-toast')).toContainText('Undone 3 changes');
  for (const t of ['Bulk one', 'Bulk two', 'Bulk three']) {
    await expect(row(alex, t).locator('[data-priority]')).toHaveCount(0);
    await expect(row(maria, t).locator('[data-priority]')).toHaveCount(0, { timeout: 3000 });
  }
  await alex.keyboard.press('Escape'); // clear the selection
  await expect(alex.getByTestId('bulk-bar')).toHaveCount(0);
  expect(await maria.evaluate(() => (window as unknown as { __noReload?: number }).__noReload)).toBe(1);
});

test('(h) Repeat → “Every weekday” shows the repeat mark; Space completes it and the next occurrence appears', async () => {
  await alex.getByTestId('task-input').fill('Water the office plants');
  await alex.getByTestId('task-input').press('Enter');
  await focusRow(alex, 'Water the office plants');
  const first = await row(alex, 'Water the office plants').getAttribute('data-key');
  await alex.keyboard.press('r');
  await alex.getByTestId('repeat-picker').locator('[data-preset=weekday]').click();
  await expect(row(alex, 'Water the office plants').getByTestId('repeat-chip')).toHaveAttribute('aria-label', 'Repeats: Every weekday');
  await expect(row(alex, 'Water the office plants')).toHaveAttribute('data-key', new RegExp(`^${KEY}-\\d+$`));
  await focusRow(alex, 'Water the office plants');
  await alex.keyboard.press(' ');
  // the completed occurrence leaves the open list, the next one (a new task, a new key) takes its place
  await expect
    .poll(async () => row(alex, 'Water the office plants').evaluateAll((els) => els.map((e) => e.getAttribute('data-key'))), { timeout: 5000 })
    .toEqual([expect.not.stringMatching(`^${first}$`)]);
  await expect(row(alex, 'Water the office plants').getByTestId('repeat-chip')).toBeVisible();
  await expect(row(alex, 'Water the office plants').locator('[data-when]')).toBeVisible();
});

test('(k) dragging a row changes the manual order, and the order survives a reload', async () => {
  for (const t of ['Order A', 'Order B', 'Order C']) {
    await alex.getByTestId('task-input').fill(t);
    await alex.getByTestId('task-input').press('Enter');
  }
  const order = async () => (await titles(alex)).filter((t) => t?.startsWith('Order '));
  await expect.poll(order).toEqual(['Order A', 'Order B', 'Order C']);
  await expect(alex.getByTestId('pending')).toHaveText('0', { timeout: 5000 }); // the server has ranked them
  const from = (await row(alex, 'Order C').boundingBox())!;
  const to = (await row(alex, 'Order A').boundingBox())!;
  await alex.mouse.move(from.x + 200, from.y + from.height / 2);
  await alex.mouse.down();
  for (let i = 1; i <= 12; i++) await alex.mouse.move(from.x + 200, from.y + from.height / 2 + ((to.y + 4 - (from.y + from.height / 2)) * i) / 12);
  await expect(alex.getByTestId('drag-overlay')).toBeVisible();
  await alex.mouse.up();
  await expect.poll(order).toEqual(['Order C', 'Order A', 'Order B']);
  await expect(alex.getByTestId('undo-toast')).toContainText(new RegExp(`Moved ${KEY}-\\d+`));
  await expect(alex.getByTestId('pending')).toHaveText('0', { timeout: 5000 });
  await alex.reload();
  await expect(alex.getByTestId('conn')).toHaveText('online');
  await expect.poll(order).toEqual(['Order C', 'Order A', 'Order B']);
  // the keyboard way: ⌥↓ moves the cursor task one down
  await focusRow(alex, 'Order C');
  await alex.keyboard.press('Alt+ArrowDown');
  await expect.poll(order).toEqual(['Order A', 'Order C', 'Order B']);
});

test('(l) ⌘K → “Go to Upcoming”; ⌘K → an action on the selection (mark done)', async () => {
  await alex.keyboard.press('ControlOrMeta+k');
  await alex.getByTestId('palette-input').fill('upcoming');
  const go = alex.locator('[data-testid=palette-item][data-key="item:tasks.go.upcoming"]');
  await expect(go).toBeVisible();
  await go.click();
  await expect(alex).toHaveURL(/\/acme\/m\/tasks\/upcoming$/);
  await expect(alex.getByTestId('upcoming')).toBeVisible();

  await openProject(alex, KEY);
  await focusRow(alex, 'Order B');
  await alex.keyboard.press('x');
  await focusRow(alex, 'Order A');
  await alex.keyboard.press('x');
  await expect(alex.getByTestId('bulk-count')).toHaveText('2 selected');
  await alex.keyboard.press('ControlOrMeta+k');
  await alex.getByTestId('palette-input').fill('mark done');
  const act = alex.locator('[data-testid=palette-item][data-key="item:tasks.sel.done"]');
  await expect(act).toContainText('2 selected');
  await alex.keyboard.press('Enter');
  await expect(row(alex, 'Order A')).toHaveCount(0);
  await expect(row(alex, 'Order B')).toHaveCount(0);
  await expect(row(maria, 'Order A')).toHaveCount(0, { timeout: 3000 });
  await expect(alex.getByTestId('undo-toast')).toContainText('Completed 2 tasks');
});

test('? shows the keyboard sheet; Q opens the quick add in the current project', async () => {
  await alex.getByTestId('tasks-title').click();
  await alex.keyboard.press('?');
  await expect(alex.getByTestId('tasks-help')).toContainText('Move to Trash');
  await alex.keyboard.press('Escape');
  await expect(alex.getByTestId('tasks-help')).toHaveCount(0);
  await alex.keyboard.press('q');
  await expect(alex.getByTestId('quick-add')).toContainText(`in Keys Lab ${KEY}`);
  await alex.getByTestId('quick-add-input').fill('Added with Q');
  await alex.keyboard.press('Enter');
  await expect(row(alex, 'Added with Q')).toBeVisible();
  await expect(row(maria, 'Added with Q')).toBeVisible({ timeout: 3000 });
});

test('pickers: a new label, Blocked by, Parent; a private project offers only its members; a saved view; layout tabs', async () => {
  await openProject(alex, KEY);
  await alex.getByTestId('task-input').fill('Picker target');
  await alex.getByTestId('task-input').press('Enter');
  await alex.getByTestId('task-input').fill('Picker blocker');
  await alex.getByTestId('task-input').press('Enter');

  // L → a label that does not exist yet is created and attached in one batch
  await focusRow(alex, 'Picker target');
  await alex.keyboard.press('l');
  await alex.getByTestId('pick-search').fill('Launch Week');
  await alex.getByTestId('label-picker').locator('[data-pick="~create"]').click();
  await alex.keyboard.press('Escape');
  await expect(row(alex, 'Picker target').locator('[data-label="launch-week"]')).toBeVisible();
  await expect(row(maria, 'Picker target').locator('[data-label="launch-week"]')).toBeVisible({ timeout: 3000 });

  // B → Blocked by another task: the row shows the blocker's key
  await focusRow(alex, 'Picker target');
  await alex.keyboard.press('b');
  await alex.getByTestId('dependency-picker').getByTestId('pick-search').fill('Picker blocker');
  await alex.getByTestId('dependency-picker').locator('[data-pick]').first().click();
  const blocker = await row(alex, 'Picker blocker').getAttribute('data-key');
  await expect(row(alex, 'Picker target').getByTestId('blocked-by')).toContainText(blocker!);

  // ⇧P → Parent: the blocker becomes a subtask of the target (folded under it)
  await focusRow(alex, 'Picker blocker');
  await alex.keyboard.press('Shift+P');
  await alex.getByTestId('parent-picker').getByTestId('pick-search').fill('Picker target');
  await alex.getByTestId('parent-picker').locator('[data-pick]').filter({ hasText: 'Picker target' }).click();
  await expect(row(alex, 'Picker blocker')).toHaveCount(0);
  await expect(row(alex, 'Picker target').getByTestId('subtask-count')).toHaveText('0/1');

  // a private project: its assignee picker lists only its members
  await command(alex, 'tasks.project.create', { id: crypto.randomUUID(), name: `Secret ${KEY}`, key: `Z${KEY}`, isPrivate: true, memberIds: [], preset: 'simple' });
  await openProject(alex, `Z${KEY}`);
  await alex.getByTestId('task-input').fill('Private matter');
  await alex.getByTestId('task-input').press('Enter');
  await focusRow(alex, 'Private matter');
  await alex.keyboard.press('a');
  await expect(alex.getByTestId('assignee-picker').locator('[data-pick]')).toHaveText([/No assignee/, /Alex \(you\)/]);
  await alex.keyboard.press('Escape');
  await expect(maria.getByTestId(`tasks-nav-project-Z${KEY}`)).toHaveCount(0);

  // a saved view (the demo's “My open in Web”: mine, open, by status, by priority)
  await alex.getByTestId('tasks-nav').getByText('My open in Web').click();
  await expect(alex).toHaveURL(/\/m\/tasks\/v\/[0-9a-f-]{36}$/);
  await expect(alex.getByTestId('tasks-title')).toHaveText('My open in Web');
  await expect(row(alex, 'Launch the new website')).toBeVisible();
  await expect(row(alex, 'Fix the signup form on Safari')).toHaveCount(0); // Maria's

  // the layouts: Board (L5b-3) and Gantt (L5c) are there
  await openProject(alex, 'WEB');
  await alex.getByTestId('layout-board').click();
  await expect(alex).toHaveURL(/\/p\/WEB\/board$/);
  await expect(alex.getByTestId('board')).toBeVisible();
  await alex.getByTestId('layout-gantt').click();
  await expect(alex).toHaveURL(/\/p\/WEB\/gantt$/);
  await expect(alex.getByTestId('gantt')).toBeVisible();
  await alex.getByTestId('layout-list').click();
  await expect(alex.getByTestId('project-list')).toBeVisible();
});

test('a bulk change over more than 100 tasks: split into batches with a notice, one toast, one ⌘Z undoes them all', async () => {
  const big = crypto.randomUUID();
  const key = `B${KEY.slice(1)}`;
  await command(alex, 'tasks.project.create', { id: big, name: `Big ${KEY}`, key, preset: 'simple' });
  const steps = Array.from({ length: 105 }, (_, i) => ({ command: 'tasks.task.create', input: { title: `Bulk item ${String(i).padStart(3, '0')}`, projectId: big } }));
  for (const part of [steps.slice(0, 100), steps.slice(100)]) {
    const r = await alex.request.post('/v1/batch', { headers: SPACE, data: { steps: part } });
    expect(r.ok(), await r.text()).toBe(true);
  }
  await openProject(alex, key);
  const rows = alex.locator('[data-testid=project-list] [data-testid=task-row]');
  await expect(rows).toHaveCount(105);
  await focusRow(alex, 'Bulk item 000');
  await alex.keyboard.press('ControlOrMeta+a');
  await expect(alex.getByTestId('bulk-count')).toHaveText('105 selected');
  await alex.keyboard.press('p');
  await alex.keyboard.press('2'); // High
  await expect(alex.getByTestId('tasks-notice')).toContainText('105 changes are sent as 2 batches of up to 100');
  await expect(alex.locator('[data-testid=undo-toast]').filter({ hasText: '105 tasks → High (2 batches of up to 100)' })).toBeVisible();
  await expect(alex.locator('[data-testid=project-list] [data-priority=high]')).toHaveCount(105);
  await expect(alex.getByTestId('pending')).toHaveText('0', { timeout: 10_000 });
  await alex.keyboard.press('ControlOrMeta+z');
  await expect(alex.locator('[data-testid=undo-toast]').filter({ hasText: 'Undone 105 changes' })).toBeVisible({ timeout: 10_000 });
  await expect(alex.locator('[data-testid=project-list] [data-priority]')).toHaveCount(0);
  await alex.keyboard.press('Escape');
});

// the tabs of this file stop listening once it is done (all files run in one worker)
test.afterAll(async () => {
  for (const p of [alex, maria]) await p?.context().close();
});
