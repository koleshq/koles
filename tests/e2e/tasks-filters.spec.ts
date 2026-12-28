/**
 * Tasks — the filter bar and saved views (L5b-2, prototype tasks/FilterBar.tsx, grill V5–V6): filters, Group and
 * Sort live in the address (Back / reload keep them); Save view → the view is in the author's navigation only; Share
 * with the project → its people see it live; a changed sort on an open view → “Modified · Update view”; deleting a view
 * has an Undo; grouped by label, a drag into another label's group changes nothing and says why.
 */
import { expect, test, type Page } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';
import { command, drag, freshKey, openProject, shot } from './tasks-helpers.ts';

let alex: Page, maria: Page;
const KEY = freshKey('F');
let project = '';
const titles = (p: Page) => p.locator('[data-testid=project-list] [data-testid=task-row]').evaluateAll((els) => els.map((e) => e.getAttribute('data-title')));

test.beforeAll(async ({ browser }) => {
  ({ page: alex } = await newSession(browser, EMAIL.Alex));
  ({ page: maria } = await newSession(browser, EMAIL.Maria));
  project = crypto.randomUUID();
  await command(alex, 'tasks.project.create', { id: project, name: `Filter Lab ${KEY}`, key: KEY, preset: 'simple' });
  const red = crypto.randomUUID();
  const blue = crypto.randomUUID();
  await command(alex, 'tasks.label.create', { id: red, name: `red-${KEY.toLowerCase()}` });
  await command(alex, 'tasks.label.create', { id: blue, name: `blue-${KEY.toLowerCase()}` });
  await command(alex, 'tasks.task.create', { title: 'Alpha low', projectId: project, priority: 'low', labelIds: [red] });
  await command(alex, 'tasks.task.create', { title: 'Bravo urgent', projectId: project, priority: 'urgent', labelIds: [blue] });
  await command(alex, 'tasks.task.create', { title: 'Charlie high', projectId: project, priority: 'high', labelIds: [red, blue] });
  for (const p of [alex, maria]) {
    await expect(p.getByTestId('conn')).toHaveText('online');
    await p.setViewportSize({ width: 1280, height: 860 });
  }
  await maria.evaluate(() => ((window as unknown as { __noReload: number }).__noReload = 1));
});

// the tabs of this file stop listening once it is done (the next files run in the same worker)
test.afterAll(async () => {
  await alex.context().close();
  await maria.context().close();
});

test('filters and sort are in the address: Priority = Urgent narrows the list; Back and reload keep the state', async () => {
  await openProject(alex, KEY);
  await expect.poll(() => titles(alex)).toEqual(['Alpha low', 'Bravo urgent', 'Charlie high']);
  await alex.locator('[data-filter=priority]').click();
  await alex.getByTestId('filter-priority').locator('[data-pick=urgent]').click();
  await alex.keyboard.press('Escape');
  await expect(alex).toHaveURL(new RegExp(`/p/${KEY}/list\\?pr=urgent$`));
  await expect.poll(() => titles(alex)).toEqual(['Bravo urgent']);
  await alex.locator('[data-filter=clear]').click();
  await expect(alex).toHaveURL(new RegExp(`/p/${KEY}/list$`));
  await alex.locator('[data-filter=sort]').click();
  await alex.getByTestId('filter-sort').locator('[data-pick=priority]').click();
  await expect(alex).toHaveURL(new RegExp(`/p/${KEY}/list\\?s=priority$`));
  await expect.poll(() => titles(alex)).toEqual(['Bravo urgent', 'Charlie high', 'Alpha low']);
  await alex.reload();
  await expect.poll(() => titles(alex)).toEqual(['Bravo urgent', 'Charlie high', 'Alpha low']);
  await shot(alex, 'filterbar');
});

test('Save view → in Alex’s navigation only; Share with the project → Maria sees it live', async () => {
  await alex.getByTestId('save-view').click();
  await alex.getByTestId('save-view-name').fill(`Hot first ${KEY}`);
  await expect(alex.getByTestId('save-view-share')).not.toBeChecked();
  await alex.getByTestId('save-view-save').click();
  await expect(alex).toHaveURL(/\/m\/tasks\/v\/[0-9a-f-]{36}$/);
  await expect(alex.getByTestId('tasks-title')).toHaveText(`Hot first ${KEY}`);
  await expect.poll(() => titles(alex)).toEqual(['Bravo urgent', 'Charlie high', 'Alpha low']); // the sort went into the view
  const nav = (p: Page) => p.getByTestId('tasks-nav').getByText(`Hot first ${KEY}`);
  await expect(nav(alex)).toBeVisible();
  await maria.waitForTimeout(800);
  await expect(nav(maria)).toHaveCount(0); // personal

  await alex.getByTestId('view-menu').click();
  await alex.getByTestId('view-menu-popover').locator('[data-menu=share]').click();
  await expect(alex.getByTestId('undo-toast')).toContainText(`Shared “Hot first ${KEY}” with Filter Lab ${KEY}`);
  await expect(nav(maria)).toBeVisible({ timeout: 3000 });
  expect(await maria.evaluate(() => (window as unknown as { __noReload?: number }).__noReload)).toBe(1);
});

test('an open view with another sort is “Modified” → Update view saves it; Save as new is offered too', async () => {
  await expect(alex.getByTestId('view-modified')).toHaveCount(0);
  await alex.locator('[data-filter=sort]').click();
  await alex.getByTestId('filter-sort').locator('[data-pick=title]').click();
  await expect(alex).toHaveURL(/\/v\/[0-9a-f-]{36}\?s=title$/);
  await expect(alex.getByTestId('view-modified')).toBeVisible();
  await expect(alex.getByTestId('view-save-new')).toBeVisible();
  await shot(alex, 'view-modified');
  await alex.getByTestId('view-update').click();
  await expect(alex.getByTestId('view-modified')).toHaveCount(0);
  await expect(alex.getByTestId('undo-toast')).toContainText(`Updated view “Hot first ${KEY}”`);
  // the view itself now sorts by title: its bare address shows that order
  const url = alex.url().replace(/\?.*$/, '');
  await alex.goto(url);
  await expect.poll(() => titles(alex)).toEqual(['Alpha low', 'Bravo urgent', 'Charlie high']);
  await expect(alex.getByTestId('view-modified')).toHaveCount(0);
});

test('grouped by label: a task shows in each label; a drag into another label’s group changes nothing and says why', async () => {
  await openProject(alex, KEY);
  await alex.locator('[data-filter=group]').click();
  await alex.getByTestId('filter-group').locator('[data-pick=label]').click();
  await expect(alex.locator(`[data-testid=project-list] [data-title="Charlie high"]`)).toHaveCount(2); // red and blue
  const src = alex.locator(`section[data-group="l-red-${KEY.toLowerCase()}"] [data-title="Alpha low"]`);
  const dst = alex.locator(`section[data-group="l-blue-${KEY.toLowerCase()}"] [data-title="Bravo urgent"]`);
  const a = (await src.boundingBox())!;
  const b = (await dst.boundingBox())!;
  await drag(alex, { x: a.x + 300, y: a.y + a.height / 2 }, { x: b.x + 300, y: b.y + b.height / 2 });
  await expect(alex.getByTestId('tasks-notice')).toContainText('A task can carry several labels');
  await expect(alex.locator(`section[data-group="l-blue-${KEY.toLowerCase()}"] [data-title="Alpha low"]`)).toHaveCount(0);
});

test('deleting a view: it leaves the navigation; Undo brings it back', async () => {
  const nav = alex.getByTestId('tasks-nav').getByText(`Hot first ${KEY}`);
  await nav.click();
  await alex.getByTestId('view-menu').click();
  await alex.getByTestId('view-menu-popover').locator('[data-menu=delete]').click();
  await expect(nav).toHaveCount(0);
  await expect(alex).toHaveURL(new RegExp(`/p/${KEY}/list`));
  await expect(alex.getByTestId('undo-toast')).toContainText(`Deleted view “Hot first ${KEY}”`);
  await expect(maria.getByTestId('tasks-nav').getByText(`Hot first ${KEY}`)).toHaveCount(0, { timeout: 3000 });
  await alex.getByTestId('undo-toast-undo').click();
  await expect(nav).toBeVisible({ timeout: 3000 });
  await expect(maria.getByTestId('tasks-nav').getByText(`Hot first ${KEY}`)).toBeVisible({ timeout: 3000 });
});
