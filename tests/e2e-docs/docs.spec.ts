/**
 * Two people write one document in two browsers (ADR 0030): they see each other's letters and carets, a lost connection loses
 * nothing, and the text is there after a reload. Nobody reloads a page to see the other's work.
 */
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { EMAIL, newSession } from '../e2e/auth.ts';

let alex: Page, maria: Page, alexCtx: BrowserContext;
const text = (p: Page) => p.getByTestId('doc-text');
const status = (p: Page) => p.getByTestId('doc-status');
const block = (p: Page, n: number): Locator => text(p).locator('> *').nth(n);
/** The text without the names at the carets. */
const plain = (p: Page) =>
  text(p).evaluate((el) => {
    const c = el.cloneNode(true) as HTMLElement;
    for (const x of c.querySelectorAll('[data-testid="doc-caret"]')) x.remove();
    return [...c.children].map((b) => b.textContent.replaceAll('\u2060', '')).join('\n');
  });
/** Puts the caret at the end of block `n`. */
async function at(p: Page, n: number) {
  await block(p, n).click();
  await p.keyboard.press('End');
}
async function write(title: string, lines: string[]) {
  await alex.getByTestId('docs-new').click();
  await expect(alex.getByTestId('doc-title')).toBeFocused();
  await alex.keyboard.type(title);
  await expect(text(alex)).toBeVisible();
  await alex.keyboard.press('Enter');
  for (const [i, l] of lines.entries()) {
    if (i) await alex.keyboard.press('Enter');
    await alex.keyboard.type(l);
  }
  await expect(status(alex)).toHaveText('Saved');
}

test.beforeAll(async ({ browser }) => {
  ({ page: alex, ctx: alexCtx } = await newSession(browser, EMAIL.Alex));
  ({ page: maria } = await newSession(browser, EMAIL.Maria));
  for (const p of [alex, maria]) {
    await p.goto('/acme/m/docs');
    await expect(p.getByTestId('conn')).toHaveText('online');
  }
});

test('a new document: named, written, and there for the other person at once', async () => {
  await expect(maria.getByTestId('docs-empty')).toBeVisible();
  await write('Launch plan', ['# Goals', 'Ship the beta.', '[ ] book the venue', 'order food']);
  await expect(text(alex).locator('h1')).toHaveText('Goals');
  await expect(text(alex).locator('ul[data-type=taskList] li')).toHaveCount(2);
  await maria.getByTestId('docs-nav-Launch plan').click();
  await expect(text(maria)).toContainText('Ship the beta.');
  await expect(maria.getByTestId('doc-present')).toHaveAttribute('aria-label', 'Here now: Alex');
  await expect(alex.getByTestId('doc-present')).toHaveAttribute('aria-label', 'Here now: Maria');
});

test('both type at the same moment: the same text for both, with each other’s caret in it', async () => {
  await at(alex, 0);
  await at(maria, 1);
  await Promise.all([alex.keyboard.type(' and dates of the launch', { delay: 15 }), maria.keyboard.type(' Then tell everyone.', { delay: 15 })]);
  await expect.poll(() => plain(alex)).toContain('Goals and dates of the launch\nShip the beta. Then tell everyone.');
  await expect.poll(() => plain(maria)).toBe(await plain(alex));
  await expect(text(alex).getByTestId('doc-caret')).toHaveText('Maria');
  await expect(text(maria).getByTestId('doc-caret')).toHaveText('Alex');
  // in one word, too
  await at(alex, 1);
  await at(maria, 1);
  await Promise.all([alex.keyboard.type('AAAAAAAAAA', { delay: 10 }), maria.keyboard.type('mmmmmmmmmm', { delay: 10 })]);
  await expect.poll(async () => (await plain(alex)) === (await plain(maria))).toBe(true);
  const line = (await plain(alex)).split('\n')[1]!;
  expect(line.replace(/[^A]/g, '')).toHaveLength(10);
  expect(line.match(/m/g)).toHaveLength(10);
});

test('undo takes back what this person wrote, not the other one', async () => {
  await alex.waitForTimeout(600); // a new step of the undo
  await at(alex, 0);
  await alex.keyboard.type(' OOPS');
  await expect(text(maria)).toContainText('OOPS');
  await at(maria, 1);
  await maria.keyboard.type(' Hers.');
  await expect(text(alex)).toContainText('Hers.');
  await alex.keyboard.press('ControlOrMeta+z');
  await expect(text(maria)).not.toContainText('OOPS');
  await expect(text(alex)).toContainText('Hers.');
});

test('without a connection one goes on writing; when it is back, both have everything', async () => {
  await alexCtx.setOffline(true);
  await alex.evaluate(() => window.__koles?.drop());
  await expect(status(alex)).toHaveText('Offline');
  await at(alex, 0);
  await alex.keyboard.type(' (from the train)');
  await at(maria, 1);
  await maria.keyboard.type(' (from the office)');
  await expect(status(maria)).toHaveText('Saved');
  await expect(text(alex)).not.toContainText('office');
  await alexCtx.setOffline(false);
  await expect(text(maria)).toContainText('(from the train)', { timeout: 20_000 });
  await expect(text(alex)).toContainText('(from the office)');
  await expect(status(alex)).toHaveText('Saved');
  expect(await plain(alex)).toBe(await plain(maria));
});

test('it is the same after a reload, and the API reads and changes it under their hands', async () => {
  const before = await plain(alex);
  await Promise.all([alex.reload(), maria.reload()]);
  await expect.poll(() => plain(alex)).toBe(before);
  await expect.poll(() => plain(maria)).toBe(before);

  const id = /\/d\/([0-9a-f-]+)/.exec(alex.url())![1]!;
  const headers = { 'x-koles-space': 'acme', origin: new URL(alex.url()).origin };
  const read = async () => ((await (await alex.request.get(`/v1/entities/${id}`, { headers })).json()) as { entity: { data: { text: string } } }).entity.data.text;
  await expect.poll(read, { timeout: 15_000 }).toContain('- [ ] book the venue');
  await at(maria, 1);
  const [done] = await Promise.all([
    alex.request.post('/v1/commands/docs.doc.edit', { headers, data: { input: { id, edits: [{ find: '- [ ] book the venue', replace: '- [x] book the venue' }], append: '## Added by a program' } } }),
    maria.keyboard.type(' While it runs.', { delay: 10 }),
  ]);
  expect(done.ok(), await done.text()).toBe(true);
  for (const p of [alex, maria]) {
    await expect(text(p).locator('li[data-checked=true] > div')).toHaveText('book the venue');
    await expect(text(p).locator('h2')).toHaveText('Added by a program');
    await expect(text(p)).toContainText('While it runs.');
  }
});

test('the buttons, a link and a phone', async ({ browser }) => {
  await write('Formats', ['plain']);
  await alex.keyboard.press('Shift+Home');
  await alex.getByTestId('doc-tool-bold').click();
  await expect(text(alex).locator('strong')).toHaveText('plain');
  await alex.getByTestId('doc-tool-link').click();
  await alex.getByTestId('doc-link-input').fill('koles.app');
  await alex.keyboard.press('Enter');
  await expect(text(alex).locator('a')).toHaveAttribute('href', 'https://koles.app');
  await alex.getByTestId('doc-tool-checklist').click();
  await expect(text(alex).locator('ul[data-type=taskList]')).toBeVisible();

  const { page, ctx } = await newSession(browser, EMAIL.Maria);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/acme/m/docs');
  await page.getByTestId('docs-row').filter({ hasText: 'Formats' }).click();
  await expect(text(page)).toContainText('plain');
  await at(page, 0);
  await page.keyboard.type(' from a phone');
  await expect(text(alex)).toContainText('plain from a phone');
  await page.getByTestId('doc-history').click();
  expect((await page.getByTestId('doc-versions').boundingBox())!.width, 'the history takes the screen').toBe(390);
  await page.getByTestId('doc-versions-close').click();
  await expect(text(page)).toBeVisible();
  await ctx.close();
});

test('a document that is closed to a person while they write says so, and lets them keep their words', async () => {
  await write('Salaries', ['secret']);
  await maria.getByTestId('docs-nav-Salaries').click();
  await expect(text(maria)).toContainText('secret');
  await expect(maria.getByTestId('doc-private')).toBeDisabled();
  await alex.getByTestId('doc-private').click();
  await expect(maria.getByTestId('doc-trouble')).toBeVisible();
  await expect(maria.getByTestId('docs-nav-Salaries')).toHaveCount(0);
  await expect(text(maria)).toHaveAttribute('contenteditable', 'false');
  await alex.keyboard.press('Escape');
  await at(alex, 0);
  await alex.keyboard.type(' raise');
  await expect(status(alex)).toHaveText('Saved');
  await expect(text(maria)).not.toContainText('raise');
  await maria.reload();
  await expect(maria.getByTestId('doc-missing')).toBeVisible();

  await alex.getByTestId('doc-delete').click();
  await expect(alex.getByTestId('docs-nav-Salaries')).toHaveCount(0);
  await alex.getByTestId('undo-toast-undo').click();
  await alex.getByTestId('docs-nav-Salaries').click();
  await expect(text(alex)).toContainText('secret raise');
});

test('the history: a version with a name, what has changed since, and the way back under the other one’s eyes', async () => {
  await write('Minutes', ['First line', 'Second line']);
  await maria.getByTestId('docs-nav-Minutes').click();
  await expect(text(maria)).toContainText('Second line');

  await alex.getByTestId('doc-history').click();
  const panel = alex.getByTestId('doc-versions');
  await expect(panel.getByTestId('doc-versions-none')).toBeVisible();
  await panel.getByTestId('doc-version-new').click();
  await panel.getByTestId('doc-version-input').fill('As agreed');
  await alex.keyboard.press('Enter');
  await expect(panel.getByTestId('doc-version')).toContainText('As agreed');

  await at(maria, 1);
  await maria.keyboard.type(', changed');
  await expect(text(alex)).toContainText('Second line, changed');
  await panel.getByTestId('doc-version').click();
  await expect(panel.locator('[data-diff="-"]')).toContainText('Second line, changed', { timeout: 20_000 }); // it settles first
  await expect(panel.locator('[data-diff="+"]')).toContainText('Second line');
  await panel.getByTestId('doc-version-restore').click();
  for (const p of [alex, maria]) await expect.poll(() => plain(p)).toBe('First line\nSecond line');
  // what it replaced is in the history too
  await expect(panel.getByTestId('doc-version')).toHaveCount(2);
  await alex.getByTestId('undo-toast-undo').click();
  await expect(text(maria)).toContainText('Second line, changed');
  await panel.getByTestId('doc-versions-close').click();
  await expect(panel).toHaveCount(0);
});
