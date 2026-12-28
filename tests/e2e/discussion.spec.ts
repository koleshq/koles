/**
 * The discussion UI of the core (K3, ADR 0018 §2 and §7) in a real browser, two people — on the dev screen
 * `/<space>/dev/discussion/<id>` (dev builds), where a dev probe module adds the slots the modules do not declare yet.
 * Sending is optimistic and reaches the other person live; the composer (Enter / Shift+Enter, @ only for people who see
 * the discussion, files, quotes by action and by drag, a draft that survives a reload); a message (rich text without HTML
 * injection, reactions, edit with history, delete with Undo, a thread); the slots (`linkify` of tasks, `cards`,
 * `messageActions`, a broken card isolated); a feed of 1 000 read in pages of 50 without a jump, and “new messages”.
 */
import { expect, test, type Locator, type Page, type Request } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';

test.describe.configure({ mode: 'serial' });

let alex: Page, maria: Page;
let mariaId = '';
const RUN = Math.random().toString(36).slice(2, 7);
let open = ''; // a discussion everyone in Acme sees
let closed = ''; // one only Alex sees
let big = ''; // 1 000 messages

const url = (id: string) => `/acme/dev/discussion/${id}`;
/** The first message in the feed with this text (a later quote of it contains it too). */
const msg = (p: Page, text: string) => p.getByTestId('feed').getByTestId('message').filter({ hasText: text }).first();
const composer = (p: Page) => p.getByTestId('composer-input');

async function openDiscussion(p: Page, id: string) {
  await p.goto(url(id));
  await expect(p.getByTestId('conn')).toHaveText('online');
  await expect(p.getByTestId('discussion')).toBeVisible();
}

async function send(p: Page, text: string) {
  await composer(p).fill(text);
  await composer(p).press('Enter');
  await expect(msg(p, text)).toBeVisible();
}

/** A standalone discussion created through the store (the dev screen's “Create” runs the same command). */
async function createDiscussion(p: Page, title: string, onlyMe: boolean): Promise<string> {
  return p.evaluate(
    async (o) => {
      const store = window.__koles!.store;
      const id = crypto.randomUUID();
      await store.runBatch([{ command: 'core.discussion.create', input: { id, title: o.title, audience: o.onlyMe ? [store.session.accountId] : null } }]);
      return id;
    },
    { title, onlyMe },
  );
}

async function hoverAnd(row: Locator, testId: string) {
  await row.hover();
  await row.getByTestId(testId).click();
}

test.beforeAll(async ({ browser }) => {
  ({ page: alex } = await newSession(browser, EMAIL.Alex));
  ({ page: maria } = await newSession(browser, EMAIL.Maria));
  for (const p of [alex, maria]) await expect(p.getByTestId('conn')).toHaveText('online');
  mariaId = await maria.evaluate(() => window.__koles!.store.session.accountId);
  open = await createDiscussion(alex, `Design review ${RUN}`, false);
  closed = await createDiscussion(alex, `Alex only ${RUN}`, true);
  await openDiscussion(alex, open);
  await openDiscussion(maria, open);
});

test('a message shows at once (prediction) and reaches Maria live', async () => {
  // Hold Alex's commands on the wire: the message must be on screen while its request has not even left.
  await alex.route(
    '**/v1/batch',
    async (r) => {
      await new Promise((res) => setTimeout(res, 4000));
      await r.continue();
    },
    { times: 1 },
  );
  const text = `Hello Maria ${RUN}`;
  await composer(alex).fill(text);
  await composer(alex).press('Enter');
  await expect(msg(alex, text)).toHaveAttribute('data-pending', 'true', { timeout: 3000 });
  await expect(composer(alex)).toHaveValue('');
  await expect(msg(alex, text)).not.toHaveAttribute('data-pending', 'true', { timeout: 15_000 });
  await expect(msg(maria, text)).toBeVisible({ timeout: 10_000 });

  // Latency to the other person, measured on an unheld send: Enter → the row in Maria's DOM.
  const live = `Live ${RUN}`;
  await composer(alex).fill(live);
  const t0 = Date.now();
  await composer(alex).press('Enter');
  await maria.waitForFunction((t) => [...document.querySelectorAll('[data-testid=message]')].some((e) => e.textContent?.includes(t)), live, { timeout: 10_000, polling: 50 });
  const ms = Date.now() - t0;
  test.info().annotations.push({ type: 'realtime ms', description: String(ms) });
  console.log(`[discussion] Alex → Maria live: ${ms} ms`);
  expect(ms).toBeLessThanOrEqual(2000);
});

test('Enter sends, Shift+Enter breaks the line; rich text is drawn, HTML stays text', async () => {
  await composer(alex).fill(`**Bold ${RUN}** _it_ \`code\` [site](https://example.com) <b>raw</b> [bad](javascript:alert(1))`);
  await composer(alex).press('Shift+Enter');
  await composer(alex).pressSequentially('- first item');
  await expect(composer(alex)).toHaveValue(/\n- first item$/);
  await composer(alex).press('Enter');
  for (const p of [alex, maria]) {
    const m = msg(p, `Bold ${RUN}`);
    await expect(m).toBeVisible({ timeout: 10_000 });
    await expect(m.locator('strong')).toHaveText(`Bold ${RUN}`);
    await expect(m.locator('em')).toHaveText('it');
    await expect(m.locator('code')).toHaveText('code');
    await expect(m.locator('a[href="https://example.com/"]')).toHaveText('site');
    await expect(m.locator('li')).toHaveText('first item');
    await expect(m.locator('b')).toHaveCount(0);
    await expect(m).toContainText('<b>raw</b>');
    await expect(m.locator('a[href^="javascript"]')).toHaveCount(0);
  }
});

test('@ offers only people who see the discussion: arrows + Enter pick, Esc closes; the mention is drawn', async () => {
  await composer(alex).fill('Hey @Ma');
  const picker = alex.getByTestId('mention-picker');
  await expect(picker.getByTestId('mention-option').filter({ hasText: 'Maria' })).toBeVisible();
  // pick by name, not by position (other specs may add people to Acme): the highlighted option must be Maria before Enter
  const active = picker.getByRole('option', { selected: true });
  await expect(active).toHaveAccessibleName('Maria');
  await composer(alex).press('ArrowDown');
  await composer(alex).press('ArrowUp');
  await expect(active).toHaveAccessibleName('Maria');
  await composer(alex).press('Enter');
  await expect(composer(alex)).toHaveValue('Hey @Maria ');
  await expect(picker).toHaveCount(0);
  // typed at once after the pick: the caret stays after the mention (it used to jump back a frame later)
  await composer(alex).pressSequentially(`take a look ${RUN}`);
  await expect(composer(alex)).toHaveValue(`Hey @Maria take a look ${RUN}`);
  await composer(alex).press('Enter');
  await expect(msg(maria, `take a look ${RUN}`).locator(`[data-mention="${mariaId}"]`)).toHaveText('@Maria', { timeout: 10_000 });
  // Esc closes the list and keeps the text
  await composer(alex).fill('@');
  await expect(picker).toBeVisible();
  await composer(alex).press('Escape');
  await expect(picker).toHaveCount(0);
  await expect(composer(alex)).toHaveValue('@');
  await composer(alex).fill('');
  // a discussion only Alex sees offers nobody
  await openDiscussion(alex, closed);
  await composer(alex).fill('@Ma');
  await expect(alex.getByTestId('mention-picker')).toHaveCount(0);
  await composer(alex).fill('');
  await openDiscussion(alex, open);
});

test('a file attached in the composer comes with the message, for Maria too', async () => {
  await alex.getByTestId('composer-file-input').setInputFiles({ name: `notes-${RUN}.txt`, mimeType: 'text/plain', buffer: Buffer.from('meeting notes') });
  await expect(alex.getByTestId('composer-file')).toHaveText(new RegExp(`notes-${RUN}\\.txt`));
  await composer(alex).fill(`With the notes ${RUN}`);
  await composer(alex).press('Enter');
  for (const p of [alex, maria]) await expect(msg(p, `With the notes ${RUN}`).getByTestId('message-file')).toContainText(`notes-${RUN}.txt`, { timeout: 15_000 });
});

test('quote: by the message’s action and by dragging it onto the composer', async () => {
  const original = msg(alex, `Hello Maria ${RUN}`);
  await hoverAnd(original, 'message-quote-action');
  await expect(alex.getByTestId('composer-quote')).toContainText(`Hello Maria ${RUN}`);
  await composer(alex).fill(`Quoted by action ${RUN}`);
  await composer(alex).press('Enter');
  const q1 = msg(maria, `Quoted by action ${RUN}`);
  await expect(q1.getByTestId('message-quote')).toContainText(`Hello Maria ${RUN}`, { timeout: 10_000 });
  await expect(q1.getByTestId('message-quote')).toContainText('Alex');

  const source = msg(alex, `take a look ${RUN}`);
  await source.hover();
  await source.getByTestId('message-drag').dragTo(alex.getByTestId('composer-drop'));
  await expect(alex.getByTestId('composer-quote')).toContainText(`take a look ${RUN}`);
  await composer(alex).fill(`Quoted by drag ${RUN}`);
  await composer(alex).press('Enter');
  await expect(msg(maria, `Quoted by drag ${RUN}`).getByTestId('message-quote')).toContainText(`take a look ${RUN}`, { timeout: 10_000 });
  // the quote leads back to its original (a core.related link from the new message)
  await expect(msg(alex, `Quoted by drag ${RUN}`).locator('button[data-testid=message-quote]')).toBeVisible({ timeout: 10_000 });
});

test('a draft (text and quote) survives a reload', async () => {
  await hoverAnd(msg(alex, `Hello Maria ${RUN}`), 'message-quote-action');
  await composer(alex).fill(`Half-written thought ${RUN}`);
  await alex.waitForTimeout(300);
  await alex.reload();
  await expect(alex.getByTestId('discussion')).toBeVisible();
  await expect(composer(alex)).toHaveValue(`Half-written thought ${RUN}`);
  await expect(alex.getByTestId('composer-quote')).toContainText(`Hello Maria ${RUN}`);
  await composer(alex).press('Escape'); // drops the quote
  await expect(alex.getByTestId('composer-quote')).toHaveCount(0);
  await composer(alex).fill('');
});

test('a reaction and taking it back, seen by both', async () => {
  const text = `React to me ${RUN}`;
  await send(alex, text);
  await hoverAnd(msg(alex, text), 'react-open');
  await alex.getByTestId('reaction-picker').locator('[data-emoji="👍"]').click();
  for (const p of [alex, maria]) await expect(msg(p, text).locator('[data-testid=reaction][data-emoji="👍"]').getByTestId('reaction-count')).toHaveText('1', { timeout: 10_000 });
  await msg(alex, text).locator('[data-testid=reaction][data-emoji="👍"]').click();
  for (const p of [alex, maria]) await expect(msg(p, text).locator('[data-testid=reaction]')).toHaveCount(0, { timeout: 10_000 });
});

test('↑ in an empty composer edits my last message; Esc cancels; saved → (edited) with its history', async () => {
  const text = `Edit me ${RUN}`;
  await send(alex, text);
  await composer(alex).click();
  await composer(alex).press('ArrowUp');
  const editor = alex.getByTestId('message-editor-input');
  await expect(editor).toHaveValue(text);
  await editor.press('Escape');
  await expect(editor).toHaveCount(0);
  await expect(msg(alex, text)).not.toContainText('(edited)');
  await composer(alex).press('ArrowUp');
  await editor.fill(`Edited ${RUN}`);
  await editor.press('Enter');
  for (const p of [alex, maria]) await expect(msg(p, `Edited ${RUN}`).getByTestId('message-edited')).toBeVisible({ timeout: 10_000 });
  await msg(maria, `Edited ${RUN}`).getByTestId('message-edited').click();
  await expect(maria.getByTestId('revision')).toContainText(text);
  await maria.keyboard.press('Escape');
});

test('delete takes the message away for both; Undo brings it back', async () => {
  const text = `Delete me ${RUN}`;
  await send(alex, text);
  await expect(msg(maria, text)).toBeVisible({ timeout: 10_000 });
  await hoverAnd(msg(alex, text), 'message-more');
  await alex.getByTestId('message-delete').click();
  await expect(msg(alex, text)).toHaveCount(0);
  await expect(msg(maria, text)).toHaveCount(0, { timeout: 10_000 });
  await alex.getByTestId('undo-toast-undo').click();
  await expect(msg(alex, text)).toBeVisible({ timeout: 15_000 });
  await expect(msg(maria, text)).toBeVisible({ timeout: 15_000 });
});

test('a reply in a thread: one level, counted under its message, live for Maria; Esc closes the thread', async () => {
  const root = `Thread root ${RUN}`;
  await send(alex, root);
  await hoverAnd(msg(alex, root), 'message-reply');
  const thread = alex.getByTestId('thread');
  await expect(thread).toBeVisible();
  await thread.getByTestId('thread-composer-input').fill(`First reply ${RUN}`);
  await thread.getByTestId('thread-composer-input').press('Enter');
  await expect(thread.getByTestId('message').filter({ hasText: `First reply ${RUN}` })).toBeVisible();
  await expect(thread.getByTestId('message-reply')).toHaveCount(0); // no reply to a reply
  await expect(msg(maria, root).getByTestId('reply-count')).toHaveText('1 reply', { timeout: 10_000 });
  await expect(maria.getByTestId('feed').getByTestId('message').filter({ hasText: `First reply ${RUN}` })).toHaveCount(0); // replies are not in the feed
  await msg(maria, root).getByTestId('thread-open').click();
  await expect(maria.getByTestId('thread').getByTestId('message').filter({ hasText: `First reply ${RUN}` })).toBeVisible();
  await maria.getByTestId('thread-composer-input').press('Escape');
  await expect(maria.getByTestId('thread')).toHaveCount(0);
  await thread.getByTestId('thread-composer-input').press('Escape');
  await expect(alex.getByTestId('thread')).toHaveCount(0);
});

test('slots: a task key becomes a link (tasks’ linkify) with a card; a menu item from a module; a broken card is isolated', async () => {
  const task = await alex.evaluate(async (title) => {
    const store = window.__koles!.store;
    const general = [...store.visible().values()].find((e) => e.type === 'tasks.project' && e.title === 'General')!;
    const id = crypto.randomUUID();
    await store.runBatch([{ command: 'tasks.task.create', input: { id, title, projectId: general.id } }]);
    return id;
  }, `Linkify me ${RUN}`);
  // the key comes from the server (the prediction may not know it): wait until the command is confirmed
  await expect
    .poll(() => alex.evaluate((id) => (window.__koles!.store.isPending(id) ? '' : ((window.__koles!.store.visible().get(id)?.data as { key?: string } | undefined)?.key ?? '')), task), { timeout: 10_000 })
    .toMatch(/^[A-Z]+-\d+$/);
  const key = await alex.evaluate((id) => (window.__koles!.store.visible().get(id)!.data as { key: string }).key, task);
  const text = `Please check ${key} ${RUN} and dev:broken`;
  await composer(alex).fill(text);
  await composer(alex).press('Enter');
  for (const p of [alex, maria]) {
    const m = msg(p, `${RUN} and dev:broken`);
    await expect(m.locator(`a[data-entity="${task}"]`)).toHaveText(key, { timeout: 10_000 });
    await expect(m.getByTestId('dev-card')).toContainText(`Linkify me ${RUN}`);
    await expect(m.getByTestId('slot-failed')).toBeVisible(); // the broken card, not the whole screen
    await expect(m).toContainText('Please check');
  }
  await hoverAnd(msg(alex, `${RUN} and dev:broken`), 'message-more');
  await alex.getByTestId('message-slot-action').filter({ hasText: 'Dev: show message id' }).click();
  await expect(alex.getByTestId('dev-probe')).toHaveText(/^[0-9a-f-]{36}$/);
  // the link opens the task where tasks shows it
  await msg(alex, `${RUN} and dev:broken`).locator(`a[data-entity="${task}"]`).click();
  await expect(alex).toHaveURL(/\/acme\/m\/tasks\/t\//);
  await openDiscussion(alex, open);
});

test('a feed of 1 000 opens with one page of 50 and reads pages of 50 upward without a jump; “new messages” when scrolled up', async () => {
  test.setTimeout(300_000);
  big = await createDiscussion(alex, `Busy ${RUN}`, false);
  const t0 = Date.now();
  await alex.evaluate(async (d) => {
    const store = window.__koles!.store;
    for (let i = 0; i < 1000; i += 100) {
      await store.runBatch(Array.from({ length: 100 }, (_, j) => ({ command: 'core.message.post', input: { id: crypto.randomUUID(), discussionId: d, body: `Seed ${i + j + 1}` } })));
    }
  }, big);
  console.log(`[discussion] 1 000 messages posted in ${((Date.now() - t0) / 1000).toFixed(1)} s`);

  const pages: Request[] = [];
  maria.on('request', (r) => {
    if (r.url().includes('/v1/entities/page') && r.url().includes(big)) pages.push(r);
  });
  await openDiscussion(maria, big);
  const rows = maria.getByTestId('feed').getByTestId('message');
  await expect(rows).toHaveCount(50, { timeout: 15_000 });
  // (one batch = one transaction = one timestamp: within it the order is by id, so no exact seed numbers here)
  await expect(rows.last()).toContainText(/Seed (9\d\d|1000)\b/);
  await maria.waitForTimeout(500);
  expect(pages).toHaveLength(1);
  expect(new URL(pages[0]!.url()).searchParams.get('before')).toBeNull();
  // grouped: one author, one header for the run; a day divider
  await expect(maria.getByTestId('feed').getByTestId('day-divider').first()).toBeVisible();
  expect(await maria.getByTestId('feed').getByTestId('message-author').count()).toBeLessThan(10);

  const feed = maria.getByTestId('feed');
  for (let n = 2; n <= 20; n++) {
    const topId = await rows.first().getAttribute('data-msg');
    await feed.evaluate((el) => (el.scrollTop = 0));
    await expect(rows).toHaveCount(n * 50, { timeout: 15_000 });
    // the message that was on top stays where it was on screen (the older page went above it)
    const box = await feed.locator(`[data-msg="${topId}"]`).boundingBox();
    const feedBox = (await feed.boundingBox())!;
    expect(box!.y - feedBox.y).toBeGreaterThanOrEqual(-4);
    expect(box!.y - feedBox.y).toBeLessThan(80);
    expect(pages).toHaveLength(n);
  }
  await expect(rows.first()).toContainText(/Seed (\d\d?|100)\b/);
  await expect(maria.getByTestId('feed-top')).toHaveText('This is the beginning of the discussion.');
  await maria.waitForTimeout(500);
  expect(pages).toHaveLength(20);
  for (const r of pages) expect(new URL(r.url()).searchParams.get('limit')).toBeNull(); // the default page: 50

  // Maria is at the top; Alex writes → “1 new message”, a click brings her down to it
  await alex.goto(url(big));
  await expect(alex.getByTestId('discussion')).toBeVisible();
  await send(alex, `Fresh one ${RUN}`);
  await expect(maria.getByTestId('feed-new')).toHaveText('↓ 1 new message', { timeout: 10_000 });
  await maria.getByTestId('feed-new').click();
  await expect(msg(maria, `Fresh one ${RUN}`)).toBeInViewport();
  await expect(maria.getByTestId('feed-new')).toHaveCount(0);
});

test.afterAll(async () => {
  // leave the shared space tidy: archive the discussions of this run (their messages go with them)
  await alex
    ?.evaluate((ids) => window.__koles?.store.runBatch(ids.map((id) => ({ command: 'core.discussion.archive', input: { id } }))), [open, closed, big].filter(Boolean))
    .catch(() => undefined);
});
