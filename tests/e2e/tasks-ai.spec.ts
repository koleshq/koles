/**
 * Tasks — AI in tasks (L5b-2, plan §4; prototype tasks/ai.ts) on the fake provider: Break down reads the steps
 * written in the description first (a local draft → one batch → Undo), and asks `/v1/ai/plan` (intent breakdown, the
 * task in focus) when there are none; the ⌘K “Break down” opens the task with the draft; “Plan my day” on Today →
 * suggestions with checkboxes → Apply sends them to `/v1/ai/apply` under a fresh run id (source = ai) → one Undo.
 */
import { expect, test, type Page } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';
import { command, day, entityData, freshKey, meId, openProject, openScreen, row, shot, syncedData } from './tasks-helpers.ts';

let alex: Page, maria: Page;
const KEY = freshKey('A');
let project = '';

async function openTask(p: Page, title: string) {
  await openProject(p, KEY);
  await row(p, title).getByTestId('row-key').click();
  await expect(p.getByTestId('task-page-title')).toHaveText(title);
}

test.beforeAll(async ({ browser }) => {
  ({ page: alex } = await newSession(browser, EMAIL.Alex));
  ({ page: maria } = await newSession(browser, EMAIL.Maria));
  project = crypto.randomUUID();
  await command(alex, 'tasks.project.create', { id: project, name: `AI Lab ${KEY}`, key: KEY, preset: 'simple' });
  for (const p of [alex, maria]) {
    await expect(p.getByTestId('conn')).toHaveText('online');
    await p.setViewportSize({ width: 1280, height: 900 });
  }
  await maria.evaluate(() => ((window as unknown as { __noReload: number }).__noReload = 1));
});

// the tabs of this file stop listening once it is done (the next files run in the same worker)
test.afterAll(async () => {
  await alex.context().close();
  await maria.context().close();
});

test('Break down from the description → 3 subtasks in one batch → Undo removes all three (for Maria too)', async () => {
  await command(alex, 'tasks.task.create', { title: 'Publish the photo book', projectId: project, description: 'Steps:\n- Choose the photos\n- Write the captions\n- Order the print' });
  await openTask(alex, 'Publish the photo book');
  await openTask(maria, 'Publish the photo book');
  await alex.getByTestId('breakdown').click();
  const draft = alex.getByTestId('breakdown-draft');
  await expect(draft).toHaveAttribute('data-source', 'local');
  await expect(draft.locator('[data-breakdown-item] input[aria-label="Subtask title"]').first()).toHaveValue('Choose the photos');
  await expect(draft.locator('[data-breakdown-item]')).toHaveCount(3);
  await shot(alex, 'breakdown-draft');
  await alex.getByTestId('breakdown-accept').click();
  const subs = alex.getByTestId('task-page-subtasks').locator('[data-testid=task-row]');
  await expect(subs).toHaveCount(3);
  expect(await subs.evaluateAll((els) => els.map((e) => e.getAttribute('data-title')))).toEqual(['Choose the photos', 'Write the captions', 'Order the print']);
  await expect(maria.getByTestId('task-page-subtasks').locator('[data-testid=task-row]')).toHaveCount(3, { timeout: 3000 });
  await expect(alex.getByTestId('undo-toast')).toContainText('Added 3 subtasks');
  await alex.getByTestId('undo-toast-undo').click();
  await expect(alex.getByTestId('task-page-subtasks')).toHaveCount(0, { timeout: 3000 });
  await expect(maria.getByTestId('task-page-subtasks')).toHaveCount(0, { timeout: 3000 });
});

test('no steps in the description → ⌘K “Break down” asks the AI (breakdown, the task in focus) → Add → attributed to AI', async () => {
  await command(alex, 'tasks.task.create', { title: 'Organise the reunion', projectId: project });
  await openTask(alex, 'Organise the reunion');
  await alex.keyboard.press('ControlOrMeta+k');
  await alex.getByTestId('palette-input').fill('break down');
  await alex.locator('[data-testid=palette-item][data-key="item:tasks.one.breakdown"]').click();
  const draft = alex.getByTestId('breakdown-draft');
  await expect(draft).toHaveAttribute('data-source', 'ai');
  await expect(draft.locator('[data-breakdown-item]')).toHaveCount(3, { timeout: 5000 });
  await alex.getByTestId('breakdown-accept').click();
  const subs = alex.getByTestId('task-page-subtasks').locator('[data-testid=task-row]');
  await expect(subs).toHaveCount(3, { timeout: 3000 });
  const id = await subs.first().getAttribute('data-task-row');
  await expect.poll(async () => (await entityData<{ source: string }>(alex, id!))?.source).toBe('ai');
});

test('Plan my day: suggestions → apply the chosen ones in one AI run → Undo', async () => {
  const me = await meId(alex);
  const due = crypto.randomUUID();
  const stale = crypto.randomUUID();
  await command(alex, 'tasks.task.create', { id: due, title: 'Send the tax form', projectId: project, assigneeId: me, dueOn: day(1) });
  await command(alex, 'tasks.task.create', { id: stale, title: 'Sort the garage', projectId: project, assigneeId: me, startOn: day(-6) });
  // both tasks reach Alex's store by the sync stream, a moment after the API answered
  const dueKey = (await syncedData<{ key: string }>(alex, due)).key;
  const staleKey = (await syncedData<{ key: string }>(alex, stale)).key;
  expect(dueKey).toMatch(new RegExp(`^${KEY}-\\d+$`));
  expect(staleKey).toMatch(new RegExp(`^${KEY}-\\d+$`));
  await openScreen(alex, 'today');
  await alex.getByTestId('plan-day').click();
  const card = alex.getByTestId('plan-card');
  await expect(card).toBeVisible();
  await expect(card.locator(`[data-suggestion="${dueKey}"]`)).toHaveAttribute('data-action', 'today');
  await expect(card.locator(`[data-suggestion="${staleKey}"]`)).toHaveAttribute('data-action', 'drop');
  // only these two (other tasks of the shared demo space may be suggested as well)
  for (const s of await card.locator('[data-suggestion]').all()) {
    const k = await s.getAttribute('data-suggestion');
    if (k !== dueKey && k !== staleKey) await s.locator('input[type=checkbox]').uncheck();
  }
  await expect(alex.getByTestId('plan-apply')).toHaveText('Apply 2');
  await shot(alex, 'plan-my-day');
  const runs: string[] = [];
  alex.on('request', (r) => r.url().endsWith('/v1/ai/apply') && runs.push(r.postData() ?? ''));
  await alex.getByTestId('plan-apply').click();
  await expect(card).toHaveCount(0);
  await expect(alex.getByTestId('today-list').locator('[data-title="Send the tax form"]')).toBeVisible({ timeout: 3000 });
  await expect(alex.getByTestId('today-list').locator('[data-title="Sort the garage"]')).toHaveCount(0, { timeout: 3000 });
  expect(runs).toHaveLength(1);
  expect((JSON.parse(runs[0]!) as { steps: unknown[] }).steps).toHaveLength(2);
  await expect.poll(async () => (await entityData<{ category: string }>(alex, stale))?.category).toBe('cancelled');
  await expect(alex.getByTestId('undo-toast')).toContainText('Planned my day · 2 changes');
  await alex.getByTestId('undo-toast-undo').click();
  await expect(alex.getByTestId('undo-toast')).toContainText('Undone 2 changes');
  await expect(alex.getByTestId('today-list').locator('[data-title="Sort the garage"]')).toBeVisible({ timeout: 3000 });
  await expect.poll(async () => (await entityData<{ startOn: string | null }>(alex, due))?.startOn).toBeNull();
});
