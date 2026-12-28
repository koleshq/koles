/**
 * AI v0 (ADR 0016 §4, the quick add's split — L5b-2) on the fake provider: every AI request is a plan on a confirmation screen; nothing is
 * written until Apply; the whole plan is one transaction and one Undo. Two people: what Alex applies (and undoes)
 * reaches Maria live, without a reload.
 */
import { expect, test, type Page } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';
import { openProject, openScreen, pick, row } from './tasks-helpers.ts';

const plan = (p: Page) => p.getByTestId('ai-plan');
const steps = (p: Page) => p.getByTestId('ai-step');

/** A paste as the browser delivers it (clipboard permissions are not needed for a synthetic event). */
async function paste(p: Page, testId: string, text: string) {
  await p.getByTestId(testId).focus();
  await p.evaluate((t) => {
    const dt = new DataTransfer();
    dt.setData('text/plain', t);
    document.activeElement!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, text);
}

let alex: Page, maria: Page;

test.beforeAll(async ({ browser }) => {
  ({ page: alex } = await newSession(browser, EMAIL.Alex));
  ({ page: maria } = await newSession(browser, EMAIL.Maria));
  for (const p of [alex, maria]) {
    await expect(p).toHaveURL(/\/acme\/m\/tasks$/);
    await expect(p.getByTestId('conn')).toHaveText('online');
    await openProject(p); // General: the new-task field puts tasks there, and both people see them
  }
  await maria.evaluate(() => ((window as unknown as { __noReload: number }).__noReload = 1));
});

test('Split into tasks: a long sentence → a plan (items, the project in focus) → a draft of 3 → Create 3 → live for Maria → Undo → gone for both', async () => {
  // L5b-2: the quick add's “Split into tasks” asks /v1/ai/plan and shows the steps as its own draft; Create applies them
  // under the plan's run id (/v1/ai/apply): one transaction, one Undo
  const titles = ['Buy oat milk for the office', 'Call the landlord about the heating', 'Renew the passport before the trip'];
  await alex.getByTestId('task-input').fill(`Thanks for the offsite, everyone. ${titles.join('. ')}.`);
  await alex.getByTestId('split-ai').click();
  const draft = alex.getByTestId('quick-draft');
  await expect(draft).toHaveAttribute('data-source', 'ai', { timeout: 5000 });
  await expect(draft.locator('[data-draft-item]')).toHaveCount(3);
  await expect(draft.locator('[data-draft-item] input[aria-label=Title]').first()).toHaveValue(titles[0]!);
  await expect(row(maria, titles[0]!)).toHaveCount(0); // a plan writes nothing
  await alex.getByTestId('quick-draft-create').click();
  await expect(draft).toHaveCount(0);
  await expect(alex.getByTestId('task-input')).toHaveValue('');
  for (const t of titles) {
    await expect(row(alex, t)).toBeVisible({ timeout: 3000 });
    await expect(row(maria, t)).toBeVisible({ timeout: 3000 });
  }
  await expect(alex.getByTestId('undo-toast')).toContainText('Created 3 tasks');
  await alex.getByTestId('undo-toast-undo').click();
  await expect(alex.getByTestId('undo-toast')).toContainText('Undone 3 changes');
  for (const t of titles) {
    await expect(row(alex, t)).toHaveCount(0, { timeout: 3000 });
    await expect(row(maria, t)).toHaveCount(0, { timeout: 3000 });
  }
  expect(await maria.evaluate(() => (window as unknown as { __noReload?: number }).__noReload)).toBe(1);
});

test('a step can be unticked; Cancel (Esc) writes nothing', async () => {
  await alex.getByTestId('ai-input').fill('create a task to water the plants');
  await alex.getByTestId('ai-input').press('Enter');
  await expect(steps(alex)).toHaveText(['Create task “Water the plants”'], { timeout: 5000 });
  await alex.keyboard.press('Escape');
  await expect(plan(alex)).toHaveCount(0);

  await paste(alex, 'ai-input', 'Sort the invoices\nArchive the receipts');
  await expect(steps(alex)).toHaveCount(2, { timeout: 5000 });
  await steps(alex).nth(1).getByRole('checkbox').uncheck();
  await expect(alex.getByTestId('ai-apply')).toHaveText(/Apply 1/);
  await alex.getByTestId('ai-cancel').click();
  await expect(plan(alex)).toHaveCount(0);
  await alex.waitForTimeout(1000);
  for (const t of ['Water the plants', 'Sort the invoices', 'Archive the receipts']) await expect(row(alex, t)).toHaveCount(0);
});

test('the palette’s AI mode: ⌘K → “Ask AI: create a task to call the bank tomorrow” → plan → Apply → the task', async () => {
  await alex.keyboard.press('ControlOrMeta+k');
  await alex.getByTestId('palette-input').fill('create a task to call the bank tomorrow');
  const ask = alex.locator('[data-testid=palette-item][data-group=ai]');
  await expect(ask).toContainText('Ask AI: create a task to call the bank tomorrow');
  await ask.click();
  await expect(steps(alex)).toHaveText([/^Create task “Call the bank” · due \d{4}-\d{2}-\d{2}$/], { timeout: 5000 });
  await alex.getByTestId('ai-apply').click();
  await expect(alex.getByTestId('undo-toast')).toHaveText(/^Applied AI plan · 1 step/); // the label is the whole text, no “Done —”
  await openScreen(alex, 'mine'); // no project → private to Alex, as a typed private task: My tasks
  await expect(row(alex, 'Call the bank')).toBeVisible({ timeout: 3000 });
  await maria.waitForTimeout(1000);
  await expect(row(maria, 'Call the bank')).toHaveCount(0);
  await openProject(alex);
});

test('inline assistant in the new-task field: ⌘J → Rephrase → Enter replaces; Break down → a plan of subtasks', async () => {
  const input = alex.getByTestId('task-input');
  await input.fill('please email the accountant.');
  await input.press('ControlOrMeta+j');
  await expect(alex.getByTestId('assist-panel')).toBeFocused();
  await alex.keyboard.press('Enter'); // Rephrase (first action)
  await expect(alex.getByTestId('assist-suggestion-text')).toHaveText('Email the accountant', { timeout: 5000 });
  await alex.keyboard.press('Enter'); // Replace
  await expect(input).toHaveValue('Email the accountant');
  await expect(input).toBeFocused();
  await input.press('Enter'); // an ordinary add
  await expect(row(maria, 'Email the accountant')).toBeVisible({ timeout: 3000 });

  await input.fill('Plan the retreat');
  await input.press('ControlOrMeta+j');
  await alex.keyboard.press('ArrowDown');
  await alex.keyboard.press('Enter'); // Break down into tasks
  await expect(steps(alex)).toHaveCount(3, { timeout: 5000 });
  await expect(steps(alex).nth(0)).toContainText('Plan the retreat: Clarify the goal');
  await alex.keyboard.press('Enter');
  for (const t of ['Plan the retreat: Clarify the goal', 'Plan the retreat: Do the main part', 'Plan the retreat: Review the result']) await expect(row(maria, t)).toBeVisible({ timeout: 3000 });

  // Esc keeps the field's own text
  await input.fill('keep my words');
  await input.press('ControlOrMeta+j');
  await alex.keyboard.press('Enter');
  await expect(alex.getByTestId('assist-suggestion-text')).toHaveText('Keep my words', { timeout: 5000 });
  await alex.keyboard.press('Escape');
  await expect(input).toHaveValue('keep my words');
  await input.fill('');
});

test('undo leaves an object someone else changed since, and says so', async () => {
  // two pasted lines in the new-task field: a draft (L5b-2), created as one batch with one Undo
  await paste(alex, 'task-input', 'Order the banners\nConfirm the caterer');
  await expect(alex.getByTestId('quick-draft').locator('[data-draft-item]')).toHaveCount(2);
  await alex.getByTestId('quick-draft-create').click();
  await expect(row(maria, 'Order the banners')).toBeVisible({ timeout: 3000 });
  // General's simple workflow: To do / Done / Cancelled — Maria cancels it with the status picker (S)
  await pick(maria, 'Order the banners', 's', 'Cancelled');
  await expect(row(alex, 'Order the banners')).toHaveCount(0, { timeout: 3000 }); // closed: out of Alex's open list
  await maria.getByTestId('toggle-completed').click(); // Maria keeps it in sight
  await alex.getByTestId('undo-toast-undo').click();
  await expect(alex.getByTestId('undo-toast')).toContainText('Undone 1 change, not undone 1: “Order the banners” — changed after it was applied');
  await expect(row(maria, 'Confirm the caterer')).toHaveCount(0, { timeout: 3000 });
  await expect(row(maria, 'Order the banners')).toHaveAttribute('data-status', 'Cancelled'); // Maria's edit is not lost
  await maria.getByTestId('toggle-completed').click();
});

// the tabs of this file stop listening once it is done (all files run in one worker)
test.afterAll(async () => {
  for (const p of [alex, maria]) await p?.context().close();
});
