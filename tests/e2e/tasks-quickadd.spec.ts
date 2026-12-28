/**
 * Tasks — the quick add (L5b-2, prototype tasks/QuickAdd.tsx, grill C5–C6): a line becomes chips as it is typed
 * and the task is created with those fields; a click on a chip keeps its text; the screen's defaults show as quiet chips
 * (Today → When today, a project → the project); story points stay text outside development projects; pasted lines →
 * a draft with checkboxes → “Create N” → one batch, one Undo — live for the second person. Q opens the same in a dialog.
 */
import { expect, test, type Page } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';
import { command, freshKey, nextWeekday, openProject, openScreen, row, shot } from './tasks-helpers.ts';

let alex: Page, maria: Page;
const KEY = freshKey('Q');

/** A paste as the browser delivers it. */
async function paste(p: Page, testId: string, text: string) {
  await p.getByTestId(testId).focus();
  await p.evaluate((t) => {
    const dt = new DataTransfer();
    dt.setData('text/plain', t);
    document.activeElement!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, text);
}

test.beforeAll(async ({ browser }) => {
  ({ page: alex } = await newSession(browser, EMAIL.Alex));
  ({ page: maria } = await newSession(browser, EMAIL.Maria));
  await command(alex, 'tasks.project.create', { id: crypto.randomUUID(), name: `Quick Lab ${KEY}`, key: KEY, preset: 'simple' });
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

test('“Call Ilya thu at 3pm by fri @maria +sales p1” → 5 chips → Enter → a task with exactly those fields', async () => {
  await openProject(alex, KEY);
  await openProject(maria, KEY);
  const input = alex.getByTestId('task-input');
  await input.fill('Call Ilya thu at 3pm by fri @maria +sales p1');
  const preview = alex.getByTestId('task-input-box').getByTestId('quick-add-preview');
  const chips = preview.locator('[data-token]');
  await expect(chips).toHaveCount(5);
  await expect(chips).toHaveText([/Thu.*15:00|15:00/, /Deadline/, /Maria/, /sales/, /Urgent/]);
  await expect(preview.getByTestId('quick-add-title')).toHaveText('Call Ilya');
  await expect(preview.locator('[data-default=project]')).toHaveText(`in Quick Lab ${KEY}`); // not typed: a quiet chip says where it goes
  await shot(alex, 'quickadd-chips');
  await input.press('Enter');

  const r = row(alex, 'Call Ilya');
  await expect(r).toBeVisible();
  await expect(input).toHaveValue('');
  await expect(r.locator('[data-when]')).toHaveAttribute('data-when', nextWeekday(4));
  await expect(r.locator('[data-when]')).toContainText('15:00');
  await expect(r.locator('[data-deadline]')).toHaveAttribute('data-deadline', nextWeekday(5));
  await expect(r.locator('[data-assignee]')).toHaveAttribute('data-assignee', 'Maria');
  await expect(r.locator('[data-label="sales"]')).toBeVisible(); // a new label, made in the same transaction
  await expect(r.locator('[data-priority]')).toHaveAttribute('data-priority', 'urgent');
  await expect(row(maria, 'Call Ilya').locator('[data-priority=urgent]')).toBeVisible({ timeout: 3000 });
  await expect(alex.getByTestId('undo-toast')).toContainText('Created “Call Ilya”');
});

test('a click on a chip keeps its text; story points stay text outside a development project', async () => {
  await openProject(alex, KEY);
  const input = alex.getByTestId('task-input');
  const preview = alex.getByTestId('task-input-box').getByTestId('quick-add-preview');
  await input.fill('Order 2 chairs p2 tomorrow');
  await expect(preview.locator('[data-token]')).toHaveCount(2);
  await preview.locator('[data-token=priority]').click();
  await expect(preview.locator('[data-token]')).toHaveCount(1);
  await expect(preview.getByTestId('quick-add-title')).toHaveText('Order 2 chairs p2');
  await expect(input).toBeFocused();
  await input.press('Enter');
  await expect(row(alex, 'Order 2 chairs p2').locator('[data-priority]')).toHaveCount(0);
  await expect(row(alex, 'Order 2 chairs p2').locator('[data-when]')).toBeVisible();

  await input.fill('Estimate the migration 3pt');
  await expect(preview.locator('[data-token]')).toHaveCount(0);
  await expect(preview.getByTestId('quick-add-title')).toHaveText('Estimate the migration 3pt');
  await input.fill('');
});

test('3 pasted lines → a draft → untick one → “Create 2” → one batch for both people → Undo removes both', async () => {
  await openProject(alex, KEY);
  await openProject(maria, KEY);
  await paste(alex, 'task-input', '- Book the venue\n- Print the badges tomorrow\n- Order the cake');
  const draft = alex.getByTestId('quick-draft');
  await expect(draft).toHaveAttribute('data-source', 'lines');
  await expect(draft.locator('[data-draft-item]')).toHaveCount(3);
  await expect(alex.getByTestId('task-input')).toHaveValue(''); // the paste did not land in the field
  await draft.locator('[data-draft-item="2"]').getByTestId('draft-check').uncheck();
  await expect(alex.getByTestId('quick-draft-create')).toHaveText('Create 2');
  await shot(alex, 'quickadd-draft');
  const batches: string[] = [];
  alex.on('request', (r) => r.url().endsWith('/v1/batch') && batches.push(r.postData() ?? ''));
  await alex.getByTestId('quick-draft-create').click();
  await expect(draft).toHaveCount(0);
  for (const t of ['Book the venue', 'Print the badges']) {
    await expect(row(alex, t)).toBeVisible();
    await expect(row(maria, t)).toBeVisible({ timeout: 3000 });
  }
  await expect(row(alex, 'Print the badges').locator('[data-when]')).toBeVisible(); // each line is parsed too
  await expect(row(alex, 'Order the cake')).toHaveCount(0);
  expect(batches).toHaveLength(1);
  expect((JSON.parse(batches[0]!) as { steps: unknown[] }).steps).toHaveLength(2);
  await expect(alex.getByTestId('undo-toast')).toContainText('Created 2 tasks');
  await alex.getByTestId('undo-toast-undo').click();
  await expect(alex.getByTestId('undo-toast')).toContainText('Undone 2 changes');
  for (const t of ['Book the venue', 'Print the badges']) {
    await expect(row(alex, t)).toHaveCount(0);
    await expect(row(maria, t)).toHaveCount(0, { timeout: 3000 });
  }
  expect(await maria.evaluate(() => (window as unknown as { __noReload?: number }).__noReload)).toBe(1);
});

test('the screen’s defaults: Q on Today shows “Today” and no project; the same line in a project goes there', async () => {
  await openScreen(alex, 'today');
  await alex.getByTestId('tasks-title').click();
  await alex.keyboard.press('q');
  const dialog = alex.getByTestId('quick-add');
  await expect(dialog.locator('[data-default=when]')).toHaveText('Today');
  await expect(dialog.locator('[data-default=project]')).toContainText('No project');
  await alex.getByTestId('quick-add-input').fill('Water the ficus');
  await shot(alex, 'quickadd-dialog-today');
  await alex.getByTestId('quick-add-input').press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(alex.getByTestId('today-list').locator('[data-title="Water the ficus"]')).toBeVisible();
  // #project in the line wins over the screen's default
  await alex.keyboard.press('q');
  await alex.getByTestId('quick-add-input').fill(`Water the palm #${KEY.toLowerCase()}`);
  await expect(dialog.locator('[data-token=project]')).toContainText(`Quick Lab ${KEY}`);
  await alex.getByTestId('quick-add-input').press('Enter');
  await openProject(alex, KEY);
  await expect(row(alex, 'Water the palm')).toBeVisible();
});
