/**
 * Tasks — projects (L5b-2, prototype tasks/ProjectDialog.tsx, grill T4, D13): a new project from the navigation
 * “+” and from ⌘K; the workflow editor — removing a status that has tasks asks where they go and moves them; the last
 * Done can not go; a private project and its members — someone outside sees neither it nor its tasks, and appears in
 * it live when added; the project menu — duplicate, archive and restore; the navigation and the header count the same.
 */
import { expect, test, type Page } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';
import { command, freshKey, openProject, row, shot } from './tasks-helpers.ts';

let alex: Page, maria: Page;
const KEY = freshKey('P');

test.beforeAll(async ({ browser }) => {
  ({ page: alex } = await newSession(browser, EMAIL.Alex));
  ({ page: maria } = await newSession(browser, EMAIL.Maria));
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

test('“+” in the navigation → New project: the key comes from the name; Create opens it; Maria sees it live', async () => {
  await alex.getByTestId('nav-new-project').click();
  const dialog = alex.getByTestId('project-dialog');
  await expect(dialog).toBeVisible();
  await alex.getByTestId('project-name').fill(`Road Trip ${KEY}`);
  await expect(alex.getByTestId('project-key')).toHaveValue(/^RT/);
  await alex.getByTestId('project-key').fill(KEY);
  await dialog.locator('[data-preset=team]').click();
  await shot(alex, 'project-dialog-new');
  await alex.getByTestId('project-save').click();
  await expect(dialog).toHaveCount(0);
  await expect(alex).toHaveURL(new RegExp(`/m/tasks/p/${KEY}/list$`));
  await expect(alex.getByTestId('tasks-title')).toHaveText(`Road Trip ${KEY}`);
  await expect(maria.getByTestId(`tasks-nav-project-${KEY}`)).toBeVisible({ timeout: 3000 });
  // a taken key is refused before the server is asked
  await alex.getByTestId('nav-new-project').click();
  await alex.getByTestId('project-name').fill('Anything');
  await alex.getByTestId('project-key').fill(KEY);
  await expect(alex.getByTestId('project-key-error')).toHaveText(`${KEY} is taken`);
  await expect(alex.getByTestId('project-save')).toBeDisabled();
  await alex.keyboard.press('Escape');
  await expect(alex.getByTestId('project-dialog')).toHaveCount(0);
});

test('⌘K → “New project” opens the same dialog', async () => {
  await alex.keyboard.press('ControlOrMeta+k');
  await alex.getByTestId('palette-input').fill('new project');
  await alex.locator('[data-testid=palette-item][data-key="item:tasks.project.new"]').click();
  await expect(alex.getByTestId('project-dialog')).toBeVisible();
  await alex.keyboard.press('Escape');
});

test('the workflow editor: removing “In review” with two tasks asks where they go → they are In progress; the last Done can’t go', async () => {
  await openProject(alex, KEY);
  await openProject(maria, KEY);
  const wf = (await alex.evaluate((key) => [...(window as unknown as { __koles: { store: { visible(): Map<string, { type: string; data: { key: string; statuses: Array<{ id: string; name: string }> } }> } } }).__koles.store.visible()].find(([, e]) => e.type === 'tasks.project' && e.data.key === key), KEY))!;
  const projectId = wf[0];
  const review = wf[1].data.statuses.find((s) => s.name === 'In review')!.id;
  for (const t of ['Review the route', 'Review the budget']) await command(alex, 'tasks.task.create', { title: t, projectId, statusId: review });
  await expect(row(alex, 'Review the route')).toHaveAttribute('data-status', 'In review');
  // the counters say the same: the navigation and the header — open tasks, subtasks included
  await expect(alex.getByTestId(`tasks-nav-project-${KEY}-count`)).toHaveText('2');
  await expect(alex.getByTestId('open-count')).toHaveText('· 2 open');

  await alex.getByTestId('project-menu').click();
  await alex.getByTestId('project-menu-popover').locator('[data-menu=settings]').click();
  const editor = alex.getByTestId('workflow-editor');
  await expect(editor.locator('[data-status-row]')).toHaveCount(6);
  await expect(editor.locator('[data-status-row="Done"]').getByTestId('status-remove')).toBeDisabled(); // the only Done
  await editor.locator('[data-status-row="In review"]').getByTestId('status-remove').click();
  await expect(alex.getByTestId('status-remap')).toContainText('2 tasks in “In review” move to');
  await alex.getByTestId('status-remap-to').selectOption({ label: 'In progress · In progress' });
  await shot(alex, 'project-dialog-statuses');
  await alex.getByTestId('status-remove-confirm').click();
  await expect(editor.locator('[data-status-row]')).toHaveCount(5);
  await expect(alex.getByTestId('workflow-remap-note')).toContainText('In review → In progress');
  await alex.getByTestId('project-save').click();
  await expect(alex.getByTestId('project-dialog')).toHaveCount(0);
  for (const t of ['Review the route', 'Review the budget']) {
    await expect(row(alex, t)).toHaveAttribute('data-status', 'In progress', { timeout: 3000 });
    await expect(row(maria, t)).toHaveAttribute('data-status', 'In progress', { timeout: 3000 });
  }
  await expect(alex.getByTestId('undo-toast')).toContainText(`Saved the settings of Road Trip ${KEY}`);
});

test('a private project: Maria sees neither it nor its tasks; added as a member, both appear for her live', async () => {
  const key = `V${KEY.slice(1)}`;
  await alex.getByTestId('nav-new-project').click();
  await alex.getByTestId('project-name').fill(`Vault ${KEY}`);
  await alex.getByTestId('project-key').fill(key);
  await alex.getByTestId('project-private').check();
  const members = alex.getByTestId('project-members');
  await expect(members.locator('[data-member="Alex"] input')).toBeDisabled(); // the creator always stays
  await expect(members.locator('[data-member="Maria"] input')).not.toBeChecked();
  await alex.getByTestId('project-save').click();
  await expect(alex).toHaveURL(new RegExp(`/p/${key}/list$`));
  await alex.getByTestId('task-input').fill('The secret plan');
  await alex.getByTestId('task-input').press('Enter');
  await expect(row(alex, 'The secret plan')).toBeVisible();
  await maria.waitForTimeout(1000);
  await expect(maria.getByTestId(`tasks-nav-project-${key}`)).toHaveCount(0);

  await alex.getByTestId('project-menu').click();
  await alex.getByTestId('project-menu-popover').locator('[data-menu=settings]').click();
  await alex.getByTestId('project-members').locator('[data-member="Maria"] input').check();
  await alex.getByTestId('project-save').click();
  await expect(maria.getByTestId(`tasks-nav-project-${key}`)).toBeVisible({ timeout: 3000 });
  await maria.getByTestId(`tasks-nav-project-${key}`).click();
  await expect(row(maria, 'The secret plan')).toBeVisible({ timeout: 3000 });
  expect(await maria.evaluate(() => (window as unknown as { __noReload?: number }).__noReload)).toBe(1);
});

test('the project menu: Duplicate opens the copy; Archive moves it to “Archived”, Restore brings it back', async () => {
  await openProject(alex, KEY);
  await alex.getByTestId('project-menu').click();
  await alex.getByTestId('project-menu-popover').locator('[data-menu=duplicate]').click();
  await expect(alex.getByTestId('tasks-title')).toHaveText(`Road Trip ${KEY} (copy)`, { timeout: 5000 });
  await expect(row(alex, 'Review the route')).toBeVisible(); // its open tasks came along

  await alex.getByTestId('project-menu').click();
  await alex.getByTestId('project-menu-popover').locator('[data-menu=archive]').click();
  await expect(alex.getByTestId('archived-banner')).toBeVisible();
  await expect(alex.getByTestId('task-input')).toHaveCount(0);
  await alex.getByTestId('nav-archived').click();
  await expect(alex.getByTestId('tasks-nav').getByText(`Road Trip ${KEY} (copy)`)).toBeVisible();
  await alex.getByTestId('unarchive').click();
  await expect(alex.getByTestId('archived-banner')).toHaveCount(0);
  await expect(alex.getByTestId('task-input')).toBeVisible();
});
