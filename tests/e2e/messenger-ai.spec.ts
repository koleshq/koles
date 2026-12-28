/**
 * The messenger, M3 (plan § M3; ADR 0018 §3–4, ADR 0011, D52) in a real browser, Alex and Maria:
 *  (a) a question in a DM lands in Maria's inbox under Questions (“asked you”); she opens it at the message, answers — the
 *      server closes the item (Done, marked “Resolved”, ADR 0020);
 *  (b) “Maria, can you…” without an @mention in a channel → Questions (“asked you · no @mention”); a reply in Alex's
 *      thread → his Threads, and his own reply in the thread closes it;
 *  (c) the catch-up bar over what was unread: “N new since …” → Summarize → 3–6 points, deterministic, each citing its
 *      message — a click scrolls to it and flashes it;
 *  (d) ⌘J opens the pane's AI panel: suggestions, an answer with citations in Alex's own rights (his private project P
 *      is there), a click opens the cited message; ⌘J again closes it;
 *  (e) `@ai` in the channel: one answer posted by the server as Alex's message with source ai, seen by both, with the
 *      notice “visible to everyone · answers within shared access of channel members”, the badge and citations — nothing
 *      of project P, which Maria cannot see; a repeat changes nothing;
 *  (f) an archived channel: no catch-up, no composer, the server refuses an `@ai` answer (409);
 *  (g) a topic row of a threads channel keeps its buttons out of its link (valid markup) and still opens by a click;
 *  (h) ADR 0020 — no client involved: “Maria, can you…?” sent through the bare API reaches Maria's open inbox live, and her
 *      answer through the bare API takes it out of Questions live (Done, “Resolved”); her page runs no inbox command.
 */
import { expect, test, type Page } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';
import { SPACE, command, meId } from './tasks-helpers.ts';

test.describe.configure({ mode: 'serial' });

let alex: Page, maria: Page;
let alexId = '', mariaId = '';
const RUN = Math.random().toString(36).slice(2, 7);
let dm = { id: '', discussionId: '' };
let chan = { id: '', discussionId: '' }; // a private chat channel: Alex, Maria
let taskP = ''; // a task of Alex's private project P (Maria is not in it)

async function open(p: Page, path: string) {
  await p.waitForTimeout(300); // a pending save of the workspace lands first
  await p.evaluate(() => window.__koles?.store.setLocal('workspace', undefined));
  await p.goto(path);
  await expect(p.getByTestId('conn')).toHaveText('online');
}

/** Type into the composer of the screen and send (the way a person does — the page's own queue and watcher see it). */
async function send(p: Page, text: string, testId = 'composer') {
  const input = p.getByTestId(`${testId}-input`);
  await input.click();
  await input.fill(text);
  await expect(input).toHaveValue(text);
  await input.press('Enter');
  await expect(input).toHaveValue('');
}

/** Post “as someone else did” — straight through the API (no page's watcher sees it; the server's rules do). */
const post = async (p: Page, discussionId: string, body: string, extra: Record<string, unknown> = {}) => (await command<{ id: string }>(p, 'core.message.post', { discussionId, body, ...extra })).id;

/** A person's inbox items in their store (what the Inbox screen draws). */
async function inboxItems(p: Page) {
  return p.evaluate(() =>
    [...window.__koles!.store.visible().values()]
      .filter((e) => e.type === 'core.inbox_item')
      .map((e) => ({ id: e.id, ...(e.data as { kind: string; state: string; subjectId: string; preview: string | null; title: string; section: string }) })),
  );
}
const itemAbout = async (p: Page, text: string) => (await inboxItems(p)).find((i) => i.preview?.includes(text));
const section = (p: Page, id: string) => p.locator(`[data-testid=inbox-section][data-section=${id}] [data-testid=inbox-row]`);

test.beforeAll(async ({ browser }) => {
  ({ page: alex } = await newSession(browser, EMAIL.Alex));
  ({ page: maria } = await newSession(browser, EMAIL.Maria));
  for (const p of [alex, maria]) await p.setViewportSize({ width: 1440, height: 900 });
  alexId = await meId(alex);
  mariaId = await meId(maria);
  dm = await command(alex, 'messenger.dm.open', { memberIds: [mariaId] });
  chan = await command(alex, 'messenger.channel.create', { name: `m3-${RUN}`, mode: 'chat', isPrivate: true, memberIds: [mariaId] });
  const p = await command<{ id: string }>(alex, 'tasks.project.create', { name: `Project P ${RUN}`, isPrivate: true });
  taskP = (await command<{ id: string }>(alex, 'tasks.task.create', { title: `Quasar investor call ${RUN}`, projectId: p.id })).id;
});

test('(a) a question in a DM → Maria’s Questions; she answers at the message and the item closes by itself', async () => {
  await open(alex, `/acme/m/messenger/c/${dm.id}`);
  await send(alex, `Got a minute for the pricing copy ${RUN}?`);

  await open(maria, '/acme/inbox');
  const row = section(maria, 'questions').filter({ hasText: `pricing copy ${RUN}` });
  await expect(row).toBeVisible({ timeout: 5000 });
  await expect(row.getByTestId('inbox-row-title')).toContainText('asked you');
  await expect(row).toHaveAttribute('data-kind', 'messenger.question');
  expect(await itemAbout(alex, `pricing copy ${RUN}`)).toBeUndefined(); // the author gets nothing

  await row.click();
  await expect(maria).toHaveURL(new RegExp(`/acme/m/messenger/c/${dm.id}\\?m=`), { timeout: 5000 });
  await send(maria, `Sure, after lunch ${RUN}`);
  await expect.poll(async () => (await itemAbout(maria, `pricing copy ${RUN}`))?.state, { timeout: 8000 }).toBe('done');
  await open(maria, '/acme/inbox');
  await expect(section(maria, 'questions').filter({ hasText: `pricing copy ${RUN}` })).toHaveCount(0);
  await maria.getByTestId('inbox-view-done').click();
  const done = maria.getByTestId('inbox-row').filter({ hasText: `pricing copy ${RUN}` });
  await expect(done).toBeVisible();
  await expect(done).toHaveAttribute('data-resolved', 'messenger');
  await expect(done.getByTestId('inbox-row-time')).toHaveText('Resolved');
});

test('(b) by name without @ → Questions; a reply in Alex’s thread → his Threads, his reply there closes it', async () => {
  await open(alex, `/acme/m/messenger/c/${chan.id}`);
  await send(alex, `Maria, can you review the launch checklist ${RUN}?`);
  await open(maria, '/acme/inbox');
  const asked = section(maria, 'questions').filter({ hasText: `launch checklist ${RUN}` });
  await expect(asked).toBeVisible({ timeout: 8000 });
  await expect(asked.getByTestId('inbox-row-title')).toContainText('no @mention');

  const root = await post(alex, chan.discussionId, `Release notes ${RUN} — draft is up`);
  await post(maria, chan.discussionId, `Reads well ${RUN}`, { parentId: root });
  await open(alex, '/acme/inbox');
  const thread = section(alex, 'threads').filter({ hasText: `Reads well ${RUN}` });
  await expect(thread).toBeVisible({ timeout: 5000 });
  await expect(thread.getByTestId('inbox-row-title')).toContainText('replied to your thread');

  // Alex answers in the thread (the thread's own composer): the item closes
  await open(alex, `/acme/m/messenger/c/${chan.id}?m=${root}`);
  await alex.locator(`[data-msg="${root}"]`).getByTestId('thread-open').click();
  await send(alex, `Thanks, merging ${RUN}`, 'thread-composer');
  await expect.poll(async () => (await inboxItems(alex)).find((i) => i.subjectId === root && i.kind === 'messenger.thread')?.state, { timeout: 8000 }).toBe('done');
});

test('(c) catch-up: “N new since …” → Summarize → 3–6 points, the same each time; a point jumps to its message', async () => {
  await command(alex, 'messenger.read.mark', { channelId: chan.id }); // what came before is read
  await open(alex, `/acme/inbox`); // Alex is elsewhere while Maria writes
  const bodies = [`The quasar launch ${RUN} moved to Friday.`, `Alex, can you check the press kit ${RUN}?`, `We decided to keep pricing at $12 ${RUN}.`, `Lunch at 1 ${RUN}`, `Deploy went fine ${RUN}, 3 services updated.`];
  const ids: string[] = [];
  for (const b of bodies) ids.push(await post(maria, chan.discussionId, b));
  await open(alex, `/acme/m/messenger/c/${chan.id}`);
  const bar = alex.getByTestId('catchup');
  await expect(bar).toBeVisible({ timeout: 5000 });
  await expect(bar.getByTestId('catchup-count')).toContainText(/\d+ new since/);
  await bar.getByTestId('catchup-summarize').click();
  const points = bar.getByTestId('catchup-point');
  await expect(points.first()).toBeVisible({ timeout: 5000 });
  const n = await points.count();
  expect(n).toBeGreaterThanOrEqual(3);
  expect(n).toBeLessThanOrEqual(6);
  const cited = await points.evaluateAll((els) => els.map((e) => e.getAttribute('data-message')));
  for (const m of cited) expect(ids).toContain(m);
  await expect(bar.getByTestId('ai-source')).toHaveAttribute('data-source', 'fake');
  const texts = await points.allTextContents();
  await bar.getByTestId('catchup-again').click();
  await expect(points).toHaveCount(n);
  expect(await points.allTextContents()).toEqual(texts); // deterministic
  await points.first().click();
  await expect(alex).toHaveURL(new RegExp(`/acme/m/messenger/c/${chan.id}\\?m=${cited[0]}$`));
  await expect(alex.locator(`[data-msg="${cited[0]}"]`)).toBeInViewport();
});

test('(d) ⌘J: the pane’s AI panel answers in Alex’s own rights with citations; a citation opens its message; ⌘J closes it', async () => {
  await open(alex, `/acme/m/messenger/c/${chan.id}`);
  await alex.keyboard.press('ControlOrMeta+j');
  const panel = alex.getByTestId('ai-panel');
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('ai-panel-suggestion').first()).toBeVisible();
  await panel.getByTestId('ai-panel-input').fill(`When is the quasar launch ${RUN}?`);
  await panel.getByTestId('ai-panel-input').press('Enter');
  const answer = panel.getByTestId('ai-answer').last();
  await expect(answer).toHaveAttribute('data-found', 'true', { timeout: 8000 });
  await expect(answer).toHaveAttribute('data-shared', 'false'); // personal: Alex's rights
  await expect(answer.getByTestId('ai-source')).toHaveAttribute('data-source', 'fake');
  const citation = answer.getByTestId('ai-citation').first();
  const target = await citation.getAttribute('data-message');
  expect(target).toBeTruthy();
  await citation.click();
  await expect(alex).toHaveURL(new RegExp(`\\?m=${target}$`), { timeout: 5000 });
  await expect(alex.locator(`[data-msg="${target}"]`)).toBeInViewport();

  // everything Alex can access: his private project P is there
  await panel.getByTestId('ai-panel-scope-all').click();
  await panel.getByTestId('ai-panel-input').fill(`quasar investor call ${RUN}`);
  await panel.getByTestId('ai-panel-send').click();
  await expect(panel.getByTestId('ai-answer').last().locator(`[data-testid=ai-citation][data-entity="${taskP}"]`)).toHaveCount(1, { timeout: 8000 });

  await panel.getByTestId('ai-panel-input').press('ControlOrMeta+j');
  await expect(panel).toHaveCount(0);
  await alex.getByTestId('messenger-ai-open').click(); // the header's button does the same
  await expect(alex.getByTestId('ai-panel')).toBeVisible();
  await alex.getByTestId('ai-panel-close').click();
  await expect(alex.getByTestId('ai-panel')).toHaveCount(0);
});

test('(e) @ai in the channel: one answer for everyone, in their shared access — nothing of P; a repeat changes nothing', async () => {
  await open(alex, `/acme/m/messenger/c/${chan.id}`);
  await open(maria, `/acme/m/messenger/c/${chan.id}`);
  await send(alex, `@ai what about the quasar launch ${RUN} and the investor call?`);
  for (const p of [alex, maria]) {
    const reply = p.getByTestId('feed').getByTestId('ai-reply');
    await expect(reply).toHaveCount(1, { timeout: 8000 });
    await expect(reply.getByTestId('ai-shared-notice')).toHaveText(/visible to everyone · answers within shared access of channel members/);
    await expect(reply.getByTestId('ai-source')).toHaveAttribute('data-source', 'fake');
    await expect(reply.getByTestId('ai-citation').first()).toBeVisible();
    await expect(reply.locator(`[data-testid=ai-citation][data-entity="${taskP}"]`)).toHaveCount(0); // Maria has no P
  }
  const answerRow = maria.locator('[data-testid=message]').filter({ has: maria.locator('[data-testid=ai-reply]') });
  await expect(answerRow).toHaveAttribute('data-author', alexId); // written from the one who asked
  const { question, answerId, source } = await alex.evaluate((d) => {
    const all = [...window.__koles!.store.visible().values()].filter((e) => e.type === 'core.message' && (e.data as { discussionId?: string }).discussionId === d);
    const a = all.find((e) => (e.data as { source?: string }).source === 'ai')!;
    const rel = window.__koles!.store.relationsOf(a.id).find((r) => r.fromId === a.id && r.meta?.kind === 'ai_answer')!;
    return { question: rel.toId, answerId: a.id, source: (a.data as { source: string }).source };
  }, chan.discussionId);
  expect(source).toBe('ai');

  // once: the page reloaded, a second request — still one answer
  await open(alex, `/acme/m/messenger/c/${chan.id}`);
  const again = await alex.request.post('/v1/ai/ask', { headers: SPACE, data: { post: true, discussionId: chan.discussionId, messageId: question } });
  expect(again.ok()).toBe(true);
  expect(await again.json()).toMatchObject({ replayed: true, posted: { messageId: answerId } });
  await maria.waitForTimeout(1500);
  await expect(maria.getByTestId('feed').getByTestId('ai-reply')).toHaveCount(1);
  // a client cannot mark its own post as the AI's
  const forged = await alex.request.post('/v1/commands/core.message.post', { headers: { ...SPACE, 'x-koles-source': 'ai' }, data: { input: { discussionId: chan.discussionId, body: `not the AI ${RUN}` } } });
  const forgedId = ((await forged.json()) as { result: { id: string } }).result.id;
  await expect.poll(() => alex.evaluate((id) => (window.__koles!.store.visible().get(id)?.data as { source?: string } | undefined)?.source, forgedId)).toBe('api');
});

test('(f) an archived channel: no catch-up, no composer, and the server takes no @ai answer', async () => {
  const old = await command<{ id: string; discussionId: string }>(alex, 'messenger.channel.create', { name: `m3-old-${RUN}`, mode: 'chat', isPrivate: true, memberIds: [mariaId] });
  await post(maria, old.discussionId, `Old news ${RUN}`);
  const q = await post(alex, old.discussionId, `@ai anything new ${RUN}?`); // through the API: no page answers it
  await command(alex, 'messenger.channel.archive', { id: old.id });
  await open(alex, `/acme/m/messenger/c/${old.id}`);
  await expect(alex.getByTestId('messenger-archived')).toBeVisible();
  await expect(alex.getByTestId('catchup')).toHaveCount(0);
  await expect(alex.getByTestId('composer-input')).toHaveCount(0);
  const r = await alex.request.post('/v1/ai/ask', { headers: SPACE, data: { post: true, discussionId: old.discussionId, messageId: q } });
  expect(r.status()).toBe(409);
});

test('(g) a threads channel: a topic row keeps its buttons out of its link, and a click on the row opens the topic', async () => {
  const t = await command<{ id: string; discussionId: string }>(alex, 'messenger.channel.create', { name: `m3-topics-${RUN}`, mode: 'threads', isPrivate: true, memberIds: [mariaId] });
  const root = await post(maria, t.discussionId, `Is the beta still on for Friday ${RUN}?`);
  await open(alex, `/acme/m/messenger/c/${t.id}`);
  const row = alex.locator(`[data-testid=messenger-topic-row][data-topic="${root}"]`);
  await expect(row.getByTestId('topic-ai-accept')).toBeVisible();
  await expect(alex.locator('[data-testid=messenger-topic-row] a button, [data-testid=messenger-topic-row] a a')).toHaveCount(0);
  expect(await row.evaluate((el) => el.tagName)).toBe('DIV');
  await row.click();
  await expect(alex).toHaveURL(new RegExp(`/acme/m/messenger/c/${t.id}/t/${root}$`));
});

test('(h) through the bare API only: by name → Maria’s Questions live; her API answer takes it out live (ADR 0020)', async () => {
  const inboxCommands: string[] = [];
  const spy = (r: { url(): string; postData(): string | null }) => {
    const body = `${r.url()} ${r.postData() ?? ''}`;
    if (/core\.inbox\.|needs\.addressed/.test(body)) inboxCommands.push(body);
  };
  maria.on('request', spy);
  await open(maria, '/acme/inbox');
  const q = await post(alex, chan.discussionId, `Maria, can you sign off the budget ${RUN}?`);
  const row = section(maria, 'questions').filter({ hasText: `sign off the budget ${RUN}` });
  await expect(row).toBeVisible({ timeout: 8000 }); // live: the page was open, nothing reloaded
  await expect(row.getByTestId('inbox-row-title')).toContainText('no @mention');

  await post(maria, chan.discussionId, `Signed off ${RUN}`);
  await expect(row).toHaveCount(0, { timeout: 8000 }); // live again
  await expect.poll(async () => (await inboxItems(maria)).find((i) => i.subjectId === q)?.state, { timeout: 8000 }).toBe('done');
  await maria.getByTestId('inbox-view-done').click();
  await expect(maria.getByTestId('inbox-row').filter({ hasText: `sign off the budget ${RUN}` })).toHaveAttribute('data-resolved', 'messenger');
  maria.off('request', spy);
  expect(inboxCommands).toEqual([]); // the server did it all
});
