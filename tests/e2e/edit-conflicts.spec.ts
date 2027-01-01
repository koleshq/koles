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

/** Whatever this page writes gets a 500, until `unrouteAll`. */
const failWrites = (p: Page) => p.route(/\/v1\/(commands\/|batch)/, (r) => r.fulfill({ status: 500, json: { error: { code: 'internal', message: 'the disk is full' } } }));

const lost = (p: Page) => p.getByTestId('lost-text');
/** The texts that wait for a choice are on the device (not only on the screen). */
const keptOnDevice = (p: Page, id: string, field = 'description') =>
  p.evaluate(async (key) => ((await (window as unknown as { __koles: { store: { keptDb: { get(s: string, k: string): Promise<{ text: string } | undefined> } } } }).__koles.store.keptDb.get('kv', key))?.text), `${id} ${field}`);
/** What `then` does in Alex's page while a write to the cache, larger than any real one, is on its way; then the page is gone. */
async function closeWhileWriting<A>(then: (arg: A) => void, arg: A) {
  await alex.evaluate(() => {
    const { idb } = (window as unknown as { __koles: { store: { idb: { put(s: string, v: unknown, k: string): Promise<unknown> } } } }).__koles.store;
    for (let n = 0; n < 5; n++) void idb.put('kv', Array.from({ length: 60_000 }, (_, i) => ({ i, t: 'x'.repeat(200) })), 'large').catch(() => undefined);
  });
  await alex.evaluate(then as (arg: unknown) => void, arg);
  await alex.reload();
}
/** Alex types a text and leaves the cursor in the editor; Maria saves another one. */
async function bothWrote(title: string): Promise<string> {
  const id = await together(title, 'old');
  await shown(alex).click();
  await editor(alex).fill('Alex’s text');
  await mariaWrites(id, 'Maria’s text');
  await expect(conflict(alex)).toBeVisible();
  await editor(alex).press('End');
  await alex.keyboard.type(', longer');
  await expect(editor(alex)).toBeFocused();
  await expect.poll(() => keptOnDevice(alex, id)).toBe('Alex’s text, longer');
  return id;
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
  await expect.poll(() => keptOnDevice(alex, id)).toBe('Alex’s offline text');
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

test('with the choice on the screen and the cursor in the editor, the page is reloaded: what was typed is there', async () => {
  const id = await bothWrote('Reloaded');
  await alex.reload();
  await expect(conflict(alex)).toBeVisible();
  await expect(editor(alex)).toHaveValue('Alex’s text, longer');
  await alex.getByTestId('conflict-keep').click();
  await expect.poll(() => description(maria, id)).toBe('Alex’s text, longer');
  await expect.poll(() => keptOnDevice(alex, id)).toBeUndefined(); // it goes when the server has it
});

test('the same with the browser’s Back and Forward', async () => {
  await bothWrote('Back and forth');
  await alex.goBack();
  await expect(editor(alex)).toHaveCount(0);
  await alex.goForward();
  await expect(conflict(alex)).toBeVisible();
  await expect(editor(alex)).toHaveValue('Alex’s text, longer');
  await alex.getByTestId('conflict-take').click();
  await expect(shown(alex)).toHaveText('Maria’s text');
});

test('Back with a text typed and nobody else’s in its way saves it, as leaving the field does', async () => {
  const id = await together('Left by Back', 'old');
  await shown(alex).click();
  await editor(alex).fill('Typed, then Back');
  await alex.goBack();
  await expect.poll(() => description(maria, id)).toBe('Typed, then Back');
});

test('Escape drops what was typed; so does typing back what was there: then the editor follows theirs', async () => {
  const id = await bothWrote('Changed their mind');
  await alex.keyboard.press('Escape');
  await expect(editor(alex)).toHaveCount(0);
  await expect(shown(alex)).toHaveText('Maria’s text');
  await expect.poll(() => keptOnDevice(alex, id)).toBeUndefined();
  await shown(alex).click();
  await alex.keyboard.press('End');
  await alex.keyboard.type('!');
  await mariaWrites(id, 'Maria’s second text');
  await expect(conflict(alex)).toBeVisible();
  await editor(alex).press('End');
  await alex.keyboard.press('Backspace');
  await expect(editor(alex)).toHaveValue('Maria’s second text');
  await expect(conflict(alex)).toHaveCount(0);
  await expect.poll(() => keptOnDevice(alex, id)).toBeUndefined();
  await alex.keyboard.press('Escape');
});

test('a text the server failed to save, and Maria wrote another since: “Save it again” does not go over hers', async () => {
  const id = await together('Refused, then changed', 'old');
  await failWrites(alex);
  await shown(alex).click();
  await editor(alex).fill('Alex’s text');
  await alex.keyboard.press('ControlOrMeta+Enter');
  await expect(conflict(alex)).toContainText('could not be saved: the disk is full');
  await alex.unrouteAll();
  await mariaWrites(id, 'Maria’s text');
  await alex.getByTestId('conflict-keep').click();
  await expect(conflict(alex)).toContainText('Someone else changed this text');
  await expect(editor(alex)).toHaveValue('Alex’s text');
  expect(await description(maria, id)).toBe('Maria’s text');
  await alex.getByTestId('conflict-take').click();
  await expect(shown(alex)).toHaveText('Maria’s text');
});

test('a text the server failed to save, corrected: leaving the field saves it', async () => {
  const id = await together('Refused, then corrected', 'old');
  await failWrites(alex);
  await shown(alex).click();
  await editor(alex).fill('Alex’s text');
  await alex.keyboard.press('ControlOrMeta+Enter');
  await expect(conflict(alex)).toContainText('could not be saved');
  await alex.unrouteAll();
  await editor(alex).fill('Alex’s text, shorter');
  await editor(alex).blur();
  await expect.poll(() => description(maria, id)).toBe('Alex’s text, shorter');
  await expect(conflict(alex)).toHaveCount(0);
});

test('the task is deleted while Alex writes in it: the text is shown with a Copy button until they let it go', async () => {
  for (const [title, write] of [
    ['Deleted, with a choice open', () => bothWrote('Deleted, with a choice open')],
    ['Deleted, only typed', async () => {
      const id = await together('Deleted, only typed', 'old');
      await shown(alex).click();
      await editor(alex).fill('Alex’s text, longer');
      return id;
    }],
  ] as const) {
    const id = await write();
    await command(maria, 'tasks.task.delete', { id });
    await expect(lost(alex)).toContainText(`“${title}” was deleted`);
    await expect(lost(alex).getByRole('textbox')).toHaveValue('Alex’s text, longer');
    await alex.reload();
    await expect(lost(alex).getByRole('textbox')).toHaveValue('Alex’s text, longer');
    await alex.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await alex.getByTestId('lost-text-copy').click();
    await expect(alex.getByTestId('lost-text-copy')).toHaveText('Copied');
    expect(await alex.evaluate(() => navigator.clipboard.readText())).toBe('Alex’s text, longer');
    await alex.getByTestId('lost-text-discard').click();
    await expect(lost(alex)).toHaveCount(0);
  }
  await alex.reload();
  await expect(alex.getByTestId('conn')).toHaveText('online');
  await expect(lost(alex)).toHaveCount(0);
});

test('a text is kept, or let go, also when the page closes while the whole cache is being written', async () => {
  const id = crypto.randomUUID(); // of no task here: the panel of lost texts shows it
  await expect(alex.getByTestId('conn')).toHaveText('online');
  await closeWhileWriting((of) => (window as unknown as { __koles: { store: { keepEdit(e: object): void } } }).__koles.store.keepEdit({ id: of, field: 'description', text: 'Alex’s last words' }), id);
  await expect(lost(alex).getByRole('textbox')).toHaveValue('Alex’s last words');
  await closeWhileWriting(() => document.querySelector<HTMLElement>('[data-testid=lost-text-discard]')!.click(), undefined);
  await expect(alex.getByTestId('conn')).toHaveText('online');
  await expect(lost(alex)).toHaveCount(0);
});

test('“Keep my text”, and the page closes before the command with it is on the device: the text is still there', async () => {
  const id = await bothWrote('Kept and closed');
  await alex.route(/\/v1\/(commands\/|batch)/, (r) => r.abort()); // no network: what is on the device is all there is
  await closeWhileWriting(() => document.querySelector<HTMLElement>('[data-testid=conflict-keep]')!.click(), undefined);
  await alex.unrouteAll();
  await alex.reload();
  // it waits for the choice again, or, if the command was on the device in time, it is sent
  await expect.poll(async () => ((await editor(alex).count()) ? editor(alex).inputValue() : description(alex, id))).toBe('Alex’s text, longer');
});

/** A text in the cache, as 0.6.0 writes it: a tab of it may be open still. */
const keptByOld = (id: string, text: string, at: number) =>
  alex.evaluate(
    ([of, words, when]) => (window as unknown as { __koles: { store: { idb: { put(s: string, v: unknown, k: string): Promise<unknown> } } } }).__koles.store.idb.put('kv', { id: of, field: 'description', text: words, at: when }, `kept:${of} description`),
    [id, text, at] as const,
  );

const inCache = (key: string) =>
  alex.evaluate((k) => (window as unknown as { __koles: { store: { idb: { get(s: string, k: string): Promise<unknown> } } } }).__koles.store.idb.get('kv', k), key);

test('a text that 0.6.0 kept in the cache is there after the update', async () => {
  const id = crypto.randomUUID();
  const byOld = (text: string, at: number) => keptByOld(id, text, at);
  await expect(alex.getByTestId('conn')).toHaveText('online');
  await byOld('From 0.6.0', Date.now());
  for (let n = 0; n < 2; n++) {
    await alex.reload(); // moved by the first start, read from its new place by the second
    await expect(lost(alex).getByRole('textbox')).toHaveValue('From 0.6.0');
  }
  await byOld('An earlier one', 1);
  await alex.reload();
  await expect(lost(alex).getByRole('textbox')).toHaveValue('From 0.6.0');
  await alex.getByTestId('lost-text-discard').click();
  await alex.reload();
  await expect(alex.getByTestId('conn')).toHaveText('online');
  await expect(lost(alex)).toHaveCount(0);
});

test('the device is full after the update: the app starts, and a text that 0.6.0 kept is there', async () => {
  await alex.addInitScript(() => {
    const proto = IDBObjectStore.prototype as unknown as { put: (this: IDBObjectStore, ...args: unknown[]) => IDBRequest };
    const { put } = proto;
    proto.put = function (...args) {
      const r = put.apply(this, args);
      if (sessionStorage.getItem('full') && this.transaction.db.name.endsWith(':kept')) this.transaction.abort();
      return r;
    };
  });
  await expect(alex.getByTestId('conn')).toHaveText('online');
  const id = crypto.randomUUID();
  await keptByOld(id, 'From 0.6.0', Date.now());
  await alex.evaluate(() => sessionStorage.setItem('full', '1'));
  for (let n = 0; n < 2; n++) {
    await alex.reload();
    await expect(alex.getByTestId('conn')).toHaveText('online');
    await expect(lost(alex).getByRole('textbox')).toHaveValue('From 0.6.0');
  }
  await alex.getByTestId('lost-text-discard').click();
  // it is still in the cache's database, and there this waits for a write of the cache, if one is on its way: a page closed before asks once more
  await expect.poll(() => inCache(`kept:${id} description`)).toBeUndefined();
  await alex.reload();
  await expect(alex.getByTestId('conn')).toHaveText('online');
  await expect(lost(alex)).toHaveCount(0);
  await alex.evaluate(() => sessionStorage.removeItem('full'));
});

test('a task deleted while Alex was offline: the text saved meanwhile is not thrown away', async () => {
  const id = await together('Deleted meanwhile', 'old');
  await alex.context().setOffline(true);
  await alex.evaluate(() => (window as unknown as { __koles: { drop(): void } }).__koles.drop());
  await expect(alex.getByTestId('conn')).not.toHaveText('online');
  await shown(alex).click();
  await editor(alex).fill('Written on the train');
  await alex.keyboard.press('ControlOrMeta+Enter');
  await command(maria, 'tasks.task.delete', { id });
  await alex.context().setOffline(false);
  await expect(lost(alex).getByRole('textbox')).toHaveValue('Written on the train', { timeout: 15_000 });
  await expect(alex.getByTestId('undo-toast')).toContainText('Your text is kept'); // it does not lie over the buttons
  await alex.getByTestId('lost-text-discard').click({ timeout: 3000 });
  await expect(lost(alex)).toHaveCount(0);
});
