/**
 * Files (ADR 0016 §1) end to end: Alex attaches a file to a task (file picker and drag & drop) → Maria, with the task's
 * attachments open, sees it appear without a reload and downloads the same bytes; Bob (another space) gets 404 for the
 * direct link; deleting shows an undo that restores the file for everyone.
 */
import { expect, test, type Browser, type Page } from '@playwright/test';
import fs from 'node:fs';
import { EMAIL, newSession } from './auth.ts';
import { openProject, row } from './tasks-helpers.ts';

async function signIn(browser: Browser, name: keyof typeof EMAIL): Promise<Page> {
  const { page } = await newSession(browser, EMAIL[name]);
  await expect(page).toHaveURL(new RegExp(`/${name === 'Bob' ? 'globex' : 'acme'}/m/tasks$`));
  await expect(page.getByTestId('conn')).toHaveText('online');
  await page.evaluate(() => ((window as unknown as { __noReload: number }).__noReload = 1));
  return page;
}
const noReload = async (p: Page) => expect(await p.evaluate(() => (window as unknown as { __noReload?: number }).__noReload)).toBe(1);
const panel = (p: Page) => p.getByTestId('attachments');
const file = (p: Page, name: string) => panel(p).locator(`[data-testid=attachment-row][data-name="${name}"]`);

const TASK = 'Sign the supplier contract';
const CONTENT = `Supplier contract v3\n${'clause '.repeat(2000)}\n`;
let alex: Page, maria: Page, bob: Page;
let fileId = '';

test.beforeAll(async ({ browser }) => {
  alex = await signIn(browser, 'Alex');
  maria = await signIn(browser, 'Maria');
  bob = await signIn(browser, 'Bob');
  await openProject(alex);
  await openProject(maria);
  await alex.getByTestId('task-input').fill(TASK);
  await alex.getByTestId('task-input').press('Enter');
  await expect(row(maria, TASK)).toBeVisible({ timeout: 5000 });
});

test('Alex attaches a file; Maria sees it live and downloads the same bytes', async () => {
  // Maria has the task's attachments open before anything is uploaded.
  await row(maria, TASK).getByTestId('task-attachments-toggle').click();
  await expect(panel(maria)).toContainText('No files yet');

  await row(alex, TASK).getByTestId('task-attachments-toggle').click();
  await panel(alex).getByTestId('attachment-input').setInputFiles({ name: 'contract-v3.txt', mimeType: 'text/plain', buffer: Buffer.from(CONTENT) });
  await expect(file(alex, 'contract-v3.txt')).toBeVisible({ timeout: 5000 });
  await expect(file(maria, 'contract-v3.txt')).toBeVisible({ timeout: 5000 });
  await expect(row(maria, TASK).getByTestId('task-attachments-toggle')).toHaveText('📎 1');
  await noReload(maria);

  fileId = /\/v1\/files\/([0-9a-f-]{36})/.exec((await file(alex, 'contract-v3.txt').locator('a').first().getAttribute('href')) ?? '')![1]!;
  const [dl] = await Promise.all([maria.waitForEvent('download'), file(maria, 'contract-v3.txt').getByTestId('attachment-download').click()]);
  expect(dl.suggestedFilename()).toBe('contract-v3.txt');
  expect(fs.readFileSync(await dl.path(), 'utf8')).toBe(CONTENT);
});

test('drag & drop uploads too', async () => {
  await panel(alex).evaluate((el) => {
    const dt = new DataTransfer();
    dt.items.add(new File(['dropped bytes'], 'dropped.md', { type: 'text/markdown' }));
    el.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }));
    el.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  });
  await expect(file(alex, 'dropped.md')).toBeVisible({ timeout: 5000 });
  await expect(file(maria, 'dropped.md')).toBeVisible({ timeout: 5000 });
});

test('Bob (another space) gets 404 for the direct link; Maria gets the file', async () => {
  expect(fileId).toMatch(/^[0-9a-f-]{36}$/);
  const forBob = await bob.request.get(`/v1/files/${fileId}`);
  expect(forBob.status()).toBe(404);
  expect(await forBob.json()).toEqual({ error: { code: 'not_found', message: 'file not found' } });
  const forMaria = await maria.request.get(`/v1/files/${fileId}`);
  expect(forMaria.status()).toBe(200);
  expect(forMaria.headers()['x-content-type-options']).toBe('nosniff');
  expect(await forMaria.text()).toBe(CONTENT);
});

test('deleting shows an undo; undo restores the file for everyone', async () => {
  const target = file(alex, 'dropped.md');
  await target.hover();
  await target.getByTestId('attachment-delete').click();
  await expect(file(alex, 'dropped.md')).toHaveCount(0);
  await expect(file(maria, 'dropped.md')).toHaveCount(0, { timeout: 5000 });
  await expect(panel(alex).getByTestId('attachment-toast')).toContainText('Deleted “dropped.md”');
  await expect(panel(alex).getByTestId('attachment-progress')).toHaveCount(0); // the finished upload row does not come back

  await panel(alex).getByTestId('attachment-undo').click();
  await expect(file(alex, 'dropped.md')).toBeVisible({ timeout: 5000 });
  await expect(file(maria, 'dropped.md')).toBeVisible({ timeout: 5000 });
  await noReload(maria);
});

test('a task created a moment ago has attachments too — even picked while it is still on its way to the server', async () => {
  // the upload used to race the create command and lose (“This item is no longer available”); the create is held here
  // for 800 ms so the file is always picked before the server knows the task.
  const title = `Files in a new task ${crypto.randomUUID().slice(0, 6)}`;
  await alex.route('**/v1/commands/tasks.task.create', async (route) => {
    await new Promise((r) => setTimeout(r, 800));
    await route.continue();
  });
  await alex.keyboard.press('ControlOrMeta+k');
  await alex.getByTestId('palette-input').fill(title);
  await alex.locator('[data-testid=palette-item][data-key="item:tasks.new"]').click();
  await expect(alex.getByTestId('task-page-title')).toHaveText(title);
  await panel(alex).getByTestId('attachment-input').setInputFiles({ name: 'minutes.txt', mimeType: 'text/plain', buffer: Buffer.from('minutes') });
  await expect(file(alex, 'minutes.txt')).toBeVisible({ timeout: 5000 });
  await expect(panel(alex)).not.toContainText('did not upload');
  await expect(panel(alex)).not.toContainText('no longer available');
  await alex.unroute('**/v1/commands/tasks.task.create');
});

// the tabs of this file stop listening once it is done (all files run in one worker)
test.afterAll(async () => {
  for (const p of [alex, maria, bob]) await p?.context().close();
});
