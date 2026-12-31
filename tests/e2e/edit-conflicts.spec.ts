/**
 * Two people edit one text at the same time (docs/concurrent-edits.md): nobody's text is lost without a word. An open
 * editor follows the other person's save while nothing was typed in it; what was typed stays, and the person chooses —
 * keep mine, take theirs, look at the difference. Ticks of one checklist by two people both stay.
 */
import { expect, test, type Page } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';
import { command, entityData, freshKey, openProject, row, shot, syncedData } from './tasks-helpers.ts';

let alex: Page, maria: Page;
const KEY = freshKey('C');
let project = '';

const editor = (p: Page) => p.getByTestId('task-description-input');
const shown = (p: Page) => p.getByTestId('task-description');
const conflict = (p: Page) => p.getByTestId('edit-conflict');
const description = async (p: Page, id: string) => (await entityData<{ description: string }>(p, id))?.description;

/** A task both have open. */
async function together(title: string, text: string): Promise<string> {
  const id = crypto.randomUUID();
  await command(alex, 'tasks.task.create', { id, title, projectId: project, description: text });
  for (const p of [alex, maria]) {
    await syncedData(p, id);
    await openProject(p, KEY);
    await row(p, title).getByTestId('row-key').click();
    await expect(p.getByTestId('task-page-title')).toHaveText(title);
  }
  return id;
}

/** Maria writes the description from the page and it reaches the server. */
async function mariaWrites(id: string, text: string) {
  await shown(maria).click();
  await editor(maria).fill(text);
  await maria.keyboard.press('ControlOrMeta+Enter');
  await expect(editor(maria)).toHaveCount(0);
  await expect.poll(() => description(alex, id)).toBe(text);
}

test.beforeAll(async ({ browser }) => {
  ({ page: alex } = await newSession(browser, EMAIL.Alex));
  ({ page: maria } = await newSession(browser, EMAIL.Maria));
  project = crypto.randomUUID();
  await command(alex, 'tasks.project.create', { id: project, name: `Conflict Lab ${KEY}`, key: KEY, preset: 'simple' });
  for (const p of [alex, maria]) {
    await expect(p.getByTestId('conn')).toHaveText('online');
    await p.setViewportSize({ width: 1280, height: 900 });
  }
});
test.afterAll(async () => {
  await alex.context().close();
  await maria.context().close();
});

test('an open editor with nothing typed follows the other person’s save, and the caret stays where it was', async () => {
  const id = await together('Follow me', 'First line\nLast line');
  await shown(alex).click();
  await expect(editor(alex)).toBeFocused();
  await editor(alex).evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(el.value.length, el.value.length));
  await mariaWrites(id, 'First line\nMaria’s line\nLast line');
  await expect(editor(alex)).toHaveValue('First line\nMaria’s line\nLast line');
  await expect(conflict(alex)).toHaveCount(0);
  // Alex goes on typing where they were: at the end
  await alex.keyboard.type(', and mine');
  await alex.keyboard.press('ControlOrMeta+Enter');
  await expect.poll(() => description(maria, id)).toBe('First line\nMaria’s line\nLast line, and mine');
  await expect(conflict(alex)).toHaveCount(0);
});

test('both typed: Alex sees both texts and the difference, and keeps theirs own', async () => {
  const id = await together('Keep mine', 'Plan:\nold');
  await shown(alex).click();
  await editor(alex).fill('Plan:\nAlex’s way');
  await mariaWrites(id, 'Plan:\nMaria’s way');
  // what Alex typed is untouched, and the choice is there before anything is saved
  await expect(conflict(alex)).toContainText('Someone else changed this text');
  await expect(editor(alex)).toHaveValue('Plan:\nAlex’s way');
  await expect(editor(alex)).toBeFocused();
  // saving does not overwrite
  await alex.keyboard.press('ControlOrMeta+Enter');
  await expect(conflict(alex)).toBeVisible();
  expect(await description(maria, id)).toBe('Plan:\nMaria’s way');
  await alex.getByTestId('conflict-diff').click();
  await expect(alex.locator('[data-testid=conflict-lines] [data-diff="="]')).toHaveText(['Plan:']);
  await expect(alex.locator('[data-testid=conflict-lines] [data-diff="-"]')).toContainText(['Maria’s way']);
  await expect(alex.locator('[data-testid=conflict-lines] [data-diff="+"]')).toContainText(['Alex’s way']);
  await shot(alex, 'conflict-diff', 'edit-conflicts');
  await alex.getByTestId('conflict-keep').click();
  await expect(editor(alex)).toHaveCount(0);
  await expect(shown(alex)).toContainText('Alex’s way');
  await expect.poll(() => description(maria, id)).toBe('Plan:\nAlex’s way');
});

test('take theirs: the other text stays, nothing is sent', async () => {
  const id = await together('Take theirs', 'old');
  await shown(alex).click();
  await editor(alex).fill('Alex’s draft');
  await mariaWrites(id, 'Maria’s text');
  await alex.getByTestId('conflict-take').click();
  await expect(editor(alex)).toHaveCount(0);
  await expect(shown(alex)).toHaveText('Maria’s text');
  await expect(conflict(alex)).toHaveCount(0);
  expect(await description(maria, id)).toBe('Maria’s text');
});

test('saved at the same moment, before the other save arrived: the refused text is kept, also across a reload', async () => {
  const id = await together('At once', 'old');
  // Alex's connection is gone for a moment: the text leaves only after Maria's is saved, and the stream does not tell them
  await alex.context().setOffline(true);
  await alex.evaluate(() => (window as unknown as { __koles: { drop(): void } }).__koles.drop());
  await expect(alex.getByTestId('conn')).not.toHaveText('online');
  await shown(alex).click();
  await editor(alex).fill('Alex’s offline text');
  await alex.keyboard.press('ControlOrMeta+Enter');
  await expect(shown(alex)).toHaveText('Alex’s offline text');
  await shown(maria).click();
  await editor(maria).fill('Maria’s text');
  await maria.keyboard.press('ControlOrMeta+Enter');
  await expect.poll(async () => ((await (await maria.request.get(`/v1/entities/${id}`, { headers: { 'x-koles-space': 'acme' } })).json()) as { entity: { data: { description: string } } }).entity.data.description).toBe('Maria’s text');
  await alex.context().setOffline(false);
  await expect(conflict(alex)).toBeVisible({ timeout: 15_000 });
  await expect(editor(alex)).toHaveValue('Alex’s offline text');
  expect(await description(maria, id)).toBe('Maria’s text');
  await alex.waitForTimeout(400); // the cache is written a moment later
  await alex.reload();
  await expect(conflict(alex)).toBeVisible();
  await expect(editor(alex)).toHaveValue('Alex’s offline text');
  await expect(editor(alex)).not.toBeFocused();
  await alex.getByTestId('conflict-keep').click();
  await expect.poll(() => description(maria, id)).toBe('Alex’s offline text');
  await alex.reload();
  await expect(shown(alex)).toHaveText('Alex’s offline text');
  await expect(conflict(alex)).toHaveCount(0);
});

test('the title: renamed by both, one chooses', async () => {
  const id = await together('Name', '');
  await alex.getByTestId('task-page-title').click();
  await expect(alex.getByTestId('task-page-title-input')).toBeFocused();
  await alex.getByTestId('task-page-title-input').fill('Alex’s name');
  await maria.getByTestId('task-page-title').click();
  await maria.getByTestId('task-page-title-input').fill('Maria’s name');
  await maria.keyboard.press('Enter');
  await expect(conflict(alex)).toContainText('Someone else changed this title');
  await expect(alex.getByTestId('task-page-title-input')).toHaveValue('Alex’s name');
  await alex.getByTestId('conflict-keep').click();
  await expect(alex.getByTestId('task-page-title')).toHaveText('Alex’s name');
  await expect(maria.getByTestId('task-page-title')).toHaveText('Alex’s name');
  await expect.poll(async () => (await entityData<{ title: string }>(maria, id))?.title).toBe('Alex’s name');
});

test('two people tick different items at the same moment: both ticks stay', async () => {
  const id = await together('Checklist', '- [ ] bread\n- [ ] milk\n- [ ] eggs');
  await Promise.all([shown(alex).locator('[data-desc-check="0"] input').check(), shown(maria).locator('[data-desc-check="2"] input').check()]);
  for (const p of [alex, maria]) {
    await expect.poll(() => description(p, id)).toBe('- [x] bread\n- [ ] milk\n- [x] eggs');
    await expect(p.getByTestId('checklist-progress')).toContainText('2/3 checked');
  }
});

test('a quick edit after one’s own tick and one’s own edit is not a conflict with oneself', async () => {
  const id = await together('Only me', '- [ ] one');
  await shown(alex).locator('[data-desc-check="0"] input').check();
  for (const text of ['- [x] one\nand', '- [x] one\nand two']) {
    await alex.getByTestId('checklist-progress').click();
    await editor(alex).fill(text);
    await alex.keyboard.press('ControlOrMeta+Enter');
  }
  await expect.poll(() => description(maria, id)).toBe('- [x] one\nand two');
  await expect(conflict(alex)).toHaveCount(0);
});
