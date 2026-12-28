/**
 * K6 (ADR 0018 §5): an owner overrides the sensitivity class of a field in Space settings. `tasks.task.description`
 * made personal — tasks name no audience for it, so nobody reads it: it leaves every client live (Alex's store holds no
 * `description` of any task), Maria's open task page keeps rendering without the description (no heading, no editor, no
 * crash), and Undo brings it back to both. Groups of modules are listed in the same panel when an enabled module declares
 * one; their rules are covered by packages/core/kernel/test/fields.test.ts.
 *
 * Gate fix (K6): the first version read `window.__koles` right after the sign-in, while the shell still showed “Loading…” —
 * the evaluation threw and `expect.poll` does not retry a throw. Every page now waits until it is connected, and the store
 * probe answers null (polled again) until the store is there.
 */
import { expect, test, type Page } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';
import { command, openProject, projectId, row } from './tasks-helpers.ts';

let alex: Page, maria: Page;

async function openSettings(p: Page) {
  await p.getByTestId('profile-button').click();
  await p.getByTestId('menu-space-settings').click();
  await expect(p.getByTestId('space-settings')).toBeVisible();
}

/** Tasks in the page's local store, and how many of them carry a `description` key; null while the shell is loading. */
const tasksWithDescription = (p: Page) =>
  p.evaluate(() => {
    const store = (window as unknown as { __koles?: { store: { visible(): Map<string, { type: string; data: Record<string, unknown> }> } } }).__koles?.store;
    if (!store) return null;
    const tasks = [...store.visible().values()].filter((e) => e.type === 'tasks.task');
    return { tasks: tasks.length, described: tasks.filter((e) => Object.hasOwn(e.data, 'description')).length };
  });

test.beforeAll(async ({ browser }) => {
  ({ page: alex } = await newSession(browser, EMAIL.Alex));
  ({ page: maria } = await newSession(browser, EMAIL.Maria));
  for (const p of [alex, maria]) await expect(p.getByTestId('conn')).toHaveText('online', { timeout: 15_000 });
});

test.afterAll(async () => {
  await command(alex, 'core.field.setClass', { type: 'tasks.task', field: 'description', class: 'public' }).catch(() => undefined);
  await alex.context().close();
  await maria.context().close();
});

test('an owner makes a field personal in Space settings: it leaves the clients live, Maria’s task page renders without it; Undo brings it back', async () => {
  const title = `Field class ${Math.random().toString(36).slice(2, 7)}`;
  const text = `Only for the right eyes ${Math.random().toString(36).slice(2, 7)}`;
  await command(alex, 'tasks.task.create', { id: crypto.randomUUID(), title, projectId: await projectId(alex, 'GEN'), description: text });

  // Maria opens the task page: the description is there
  await openProject(maria, 'GEN');
  await row(maria, title).getByTestId('row-key').click();
  await expect(maria.getByTestId('task-page-title')).toHaveText(title);
  await expect(maria.getByTestId('task-description')).toContainText(text);
  await expect.poll(async () => (await tasksWithDescription(alex))?.described ?? 0, { timeout: 10_000 }).toBeGreaterThan(0);

  try {
    await openSettings(alex);
    const section = alex.getByTestId('field-classes');
    await expect(section).toBeVisible();
    await section.getByTestId('field-class-type').selectOption('tasks.task');
    await section.getByTestId('field-class-field').fill('description');
    await section.getByTestId('field-class-class').selectOption('personal');
    await section.getByTestId('field-class-set').click();
    await expect(alex.getByTestId('undo-toast')).toContainText('tasks.task.description is personal');
    await expect(section.locator('[data-testid=field-class-row][data-field="tasks.task.description"]')).toHaveAttribute('data-class', 'personal');

    // tasks carry no personal audience: nobody reads it now — the key is gone from every task in Alex's store …
    await expect.poll(async () => (await tasksWithDescription(alex))?.described, { timeout: 15_000 }).toBe(0);
    expect((await tasksWithDescription(alex))?.tasks).toBeGreaterThan(0);
    // … and Maria's open task page keeps rendering, without the description (no heading, no editor over the hidden text)
    await expect(maria.getByTestId('task-description')).toHaveCount(0, { timeout: 15_000 });
    await expect(maria.getByTestId('task-page-title')).toHaveText(title);
    await expect(maria.getByText(text)).toHaveCount(0);

    await alex.getByTestId('undo-toast-undo').click();
    await expect(section.locator('[data-testid=field-class-row][data-field="tasks.task.description"]')).toHaveAttribute('data-class', 'public');
    await expect.poll(async () => (await tasksWithDescription(alex))?.described ?? 0, { timeout: 15_000 }).toBeGreaterThan(0);
    await expect(maria.getByTestId('task-description')).toContainText(text, { timeout: 15_000 });
  } finally {
    await command(alex, 'core.field.setClass', { type: 'tasks.task', field: 'description', class: 'public' });
  }
});
