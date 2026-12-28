/**
 * The messenger, M2 (plan § M2; ADR 0010, ADR 0018 §4 and §7) in a real browser, Alex and Maria:
 * the AI's extract chip under a message that states a decision — Record → the form prefilled by the server's extraction
 * (fake provider, its badge) → confirmed → the decision's card under the message, the channel's count, one Undo; “Record
 * decision” from a message's menu; `D-N` in a text is a link and a card for whoever sees the decision and plain text for
 * whoever does not; the log — Active / Superseded, a supersede with a new decision and its Undo, the project's log through
 * the relation; a task from the chip (prefilled, linked) with its live card (“Take it”); “Create task from message” in a
 * private channel — the task's page shows the message to Alex and “a message in a private channel”, without its text or
 * author, to Maria; the AI's title of a topic — Accept (marked AI) and Edit; an archived channel offers nothing to write.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';
import { SPACE, meId } from './tasks-helpers.ts';

test.describe.configure({ mode: 'serial' });

let alex: Page, maria: Page;
let mariaId = '';
const RUN = Math.random().toString(36).slice(2, 7);
const PUB = `m2-${RUN}`; // a public chat channel, both in it
const PRIV = `m2-private-${RUN}`; // Alex only
const TOPICS = `m2-topics-${RUN}`; // a threads channel
let pub = { id: '', discussionId: '' };
let priv = { id: '', discussionId: '' };
let topics = { id: '', discussionId: '' };

async function open(p: Page, path = '/acme/m/messenger') {
  await p.waitForTimeout(300); // a pending save of the workspace lands first
  await p.evaluate(() => window.__koles?.store.setLocal('workspace', undefined));
  await p.goto(path);
  await expect(p.getByTestId('conn')).toHaveText('online');
}

async function createChannel(p: Page, input: Record<string, unknown>) {
  return p.evaluate(async (i) => {
    const id = crypto.randomUUID();
    const discussionId = crypto.randomUUID();
    await window.__koles!.store.runBatch([{ command: 'messenger.channel.create', input: { id, discussionId, ...i } }]);
    return { id, discussionId };
  }, input);
}

async function post(p: Page, discussionId: string, body: string, extra: Record<string, unknown> = {}) {
  return p.evaluate(
    async ({ d, b, x }) => {
      const id = crypto.randomUUID();
      await window.__koles!.store.runBatch([{ command: 'core.message.post', input: { id, discussionId: d, body: b, ...x } }]);
      return id;
    },
    { d: discussionId, b: body, x: extra },
  );
}

/** The decisions of the person's store (what the log and `linkify` read). */
async function decisions(p: Page) {
  return p.evaluate(() =>
    [...window.__koles!.store.visible().values()]
      .filter((e) => e.type === 'messenger.decision')
      .map((e) => ({ id: e.id, ...(e.data as { key: string; text: string; status: string; channelId: string | null; supersededBy: string | null }) })),
  );
}

const row = (p: Page, id: string) => p.locator(`[data-msg="${id}"]`);
const chip = (p: Page, id: string) => p.locator(`[data-testid=extract-chip][data-message="${id}"]`);
const cardsOf = (p: Page, id: string) => p.locator(`[data-testid=message-source-cards][data-message="${id}"]`);

async function menuAction(p: Page, messageId: string, title: string) {
  const r = row(p, messageId);
  await r.hover();
  await r.getByTestId('message-more').click();
  await p.getByTestId('message-slot-action').filter({ hasText: title }).click();
}

async function openChannel(p: Page, id: string) {
  await open(p, `/acme/m/messenger/c/${id}`);
  await expect(p.getByTestId('messenger-channel')).toHaveAttribute('data-channel', id);
}

async function undo(p: Page) {
  await p.getByTestId('undo-toast-undo').click();
  await expect(p.getByTestId('undo-toast')).toContainText('Undone', { timeout: 5000 });
}

const within = (l: Locator, testId: string) => l.getByTestId(testId);

test.beforeAll(async ({ browser }) => {
  ({ page: alex } = await newSession(browser, EMAIL.Alex));
  ({ page: maria } = await newSession(browser, EMAIL.Maria));
  for (const p of [alex, maria]) await p.setViewportSize({ width: 1440, height: 900 });
  mariaId = await meId(maria);
  await open(alex);
  pub = await createChannel(alex, { name: PUB, mode: 'chat', memberIds: [mariaId] });
  priv = await createChannel(alex, { name: PRIV, mode: 'chat', isPrivate: true });
  topics = await createChannel(alex, { name: TOPICS, mode: 'threads', memberIds: [mariaId] });
});

test('(a) the extract chip: Looks like a decision → the prefilled form → recorded, its card and the count; one Undo', async () => {
  await open(maria);
  const said = await post(maria, pub.discussionId, `Decided: we ship the beta ${RUN} on Oct 14 without the export.`);
  await openChannel(alex, pub.id);
  await expect(alex.getByTestId('messenger-decisions-count')).toHaveText('0');
  const c = chip(alex, said);
  await expect(c).toHaveAttribute('data-kind', 'decision');
  await expect(c).toContainText('Looks like a decision');
  await within(c, 'extract-chip-open').click();
  const form = alex.getByTestId('extract-form');
  await expect(form.getByTestId('ai-source')).toHaveAttribute('data-source', 'fake'); // the server's extraction answered
  await expect(form.getByTestId('decision-text')).toHaveValue(`We ship the beta ${RUN} on Oct 14 without the export`);
  await expect(form.locator(`[data-testid=decision-by-person][data-person="${mariaId}"]`)).toHaveAttribute('aria-pressed', 'true'); // who said it
  // nothing is created before the person confirms
  expect((await decisions(alex)).some((d) => d.text.includes(RUN))).toBe(false);
  await form.getByTestId('extract-confirm').click();
  await expect(alex.getByTestId('undo-toast')).toContainText('Recorded decision');
  const card = cardsOf(alex, said).getByTestId('decision-card');
  await expect(card).toBeVisible({ timeout: 5000 });
  await expect(card).toHaveAttribute('data-status', 'active');
  await expect(card.getByTestId('decision-card-text')).toHaveText(`We ship the beta ${RUN} on Oct 14 without the export`);
  await expect(alex.locator(`[data-testid=extract-made][data-message="${said}"]`)).toContainText('Recorded decision · D-');
  await expect(alex.getByTestId('messenger-decisions-count')).toHaveText('1');
  // Maria sees it live
  await openChannel(maria, pub.id);
  await expect(cardsOf(maria, said).getByTestId('decision-card')).toBeVisible({ timeout: 5000 });
  // one Undo takes the decision and its link; the chip is back
  await undo(alex);
  await expect(cardsOf(alex, said)).toHaveCount(0, { timeout: 5000 });
  await expect(alex.getByTestId('messenger-decisions-count')).toHaveText('0');
  await expect(chip(alex, said)).toBeVisible();
  // × hides the chip for this person (kept on this device)
  await within(chip(alex, said), 'extract-chip-dismiss').click();
  await expect(chip(alex, said)).toHaveCount(0);
  await alex.waitForTimeout(300); // the device keeps it (IndexedDB)
  await alex.reload();
  await expect(alex.getByTestId('conn')).toHaveText('online');
  await expect(row(alex, said)).toBeVisible();
  await expect(chip(alex, said)).toHaveCount(0);
  await expect(chip(maria, said)).toBeVisible(); // Maria's is hers
});

test('(b) “Record decision” from the menu; D-N in a text links to it — only for who sees it', async () => {
  const said = await post(maria, pub.discussionId, `Pricing ${RUN}: agreed. We keep the free plan at 3 projects.`);
  await openChannel(alex, pub.id);
  await menuAction(alex, said, 'Record decision');
  const dialog = alex.getByTestId('decision-dialog');
  await expect(dialog.getByTestId('decision-text')).toHaveValue('We keep the free plan at 3 projects');
  await expect(dialog.getByTestId('decision-source')).toContainText(`Pricing ${RUN}`);
  await dialog.getByTestId('decision-save').click();
  await expect(cardsOf(alex, said).getByTestId('decision-card')).toBeVisible({ timeout: 5000 });
  const d = (await decisions(alex)).find((x) => x.text === 'We keep the free plan at 3 projects')!;
  expect(d.channelId).toBe(pub.id);

  // a private decision Maria cannot see: its key stays text for her
  const secret = await post(alex, priv.discussionId, `Decided: the private roadmap ${RUN} stays internal.`);
  await openChannel(alex, priv.id);
  await menuAction(alex, secret, 'Record decision');
  await alex.getByTestId('decision-dialog').getByTestId('decision-save').click();
  await expect(cardsOf(alex, secret).getByTestId('decision-card')).toBeVisible({ timeout: 5000 });
  const hidden = (await decisions(alex)).find((x) => x.text.includes(`private roadmap ${RUN}`))!;
  expect((await decisions(maria)).some((x) => x.id === hidden.id)).toBe(false);

  const ref = await post(maria, pub.discussionId, `As per ${d.key} the export waits; see ${hidden.key} too.`);
  await openChannel(alex, pub.id);
  await expect(row(alex, ref).locator(`a[data-entity="${d.id}"]`)).toHaveText(d.key);
  await expect(row(alex, ref).locator(`a[data-entity="${hidden.id}"]`)).toHaveText(hidden.key);
  await expect(row(alex, ref).getByTestId('decision-card')).toHaveCount(2);
  await openChannel(maria, pub.id);
  await expect(row(maria, ref).locator(`a[data-entity="${d.id}"]`)).toHaveText(d.key);
  await expect(row(maria, ref).locator(`a[data-entity="${hidden.id}"]`)).toHaveCount(0); // plain text for her
  await expect(row(maria, ref)).toContainText(hidden.key);
  await expect(row(maria, ref).getByTestId('decision-card')).toHaveCount(1);
  // the link opens the decision in its log
  await row(maria, ref).locator(`a[data-entity="${d.id}"]`).click();
  await expect(maria).toHaveURL(new RegExp(`/acme/m/messenger/decisions\\?channel=${pub.id}&d=${d.id}$`));
  await expect(maria.locator(`[data-testid=decision-row][data-decision="${d.id}"]`)).toBeVisible();
});

test('(c) the log: counts, Active / Superseded, supersede with a new decision and its Undo, the project’s log', async () => {
  await openChannel(alex, pub.id);
  await expect(alex.getByTestId('messenger-decisions-count')).toHaveText('1');
  await alex.getByTestId('messenger-decisions-open').click();
  await expect(alex).toHaveURL(new RegExp(`/acme/m/messenger/decisions\\?channel=${pub.id}$`));
  const log = alex.getByTestId('decisions');
  const d = (await decisions(alex)).find((x) => x.text === 'We keep the free plan at 3 projects')!;
  const old = log.locator(`[data-testid=decision-row][data-decision="${d.id}"]`);
  await expect(old).toHaveAttribute('data-status', 'active');
  await expect(log.getByTestId('decisions-filter-active')).toContainText('1');

  // supersede it with a new decision
  await old.getByTestId('decision-menu').click();
  await alex.getByTestId('decision-supersede-new').click();
  const dialog = alex.getByTestId('decision-dialog');
  await expect(dialog.getByTestId('decision-replaces')).toContainText(d.key);
  await dialog.getByTestId('decision-text').fill(`The free plan has 5 projects ${RUN}`);
  await dialog.getByTestId('decision-save').click();
  await expect(old).toHaveAttribute('data-status', 'superseded', { timeout: 5000 });
  await expect(old.getByTestId('decision-superseded-by')).toBeVisible();
  await expect(log.getByTestId('decisions-filter-superseded')).toContainText('1');
  await log.getByTestId('decisions-filter-active').click();
  await expect(old).toHaveCount(0);
  await expect(log.getByTestId('decision-row')).toHaveCount(1);
  await log.getByTestId('decisions-filter-superseded').click();
  await expect(log.getByTestId('decision-row')).toHaveCount(1);
  await expect(old).toBeVisible();
  // Undo: the old one holds again, the new one is gone
  await undo(alex);
  await log.getByTestId('decisions-filter-all').click();
  await expect(old).toHaveAttribute('data-status', 'active', { timeout: 5000 });
  await expect(log.getByTestId('decision-row')).toHaveCount(1);

  // into the project's log (a relation of the graph to the General project)
  await old.getByTestId('decision-menu').click();
  await alex.getByTestId('decision-edit').click();
  const edit = alex.getByTestId('decision-dialog');
  await edit.getByTestId('decision-project').selectOption({ label: 'General' });
  await edit.getByTestId('decision-save').click();
  await expect(alex.getByTestId('undo-toast')).toContainText('Changed the decision');
  const scope = log.getByTestId('decisions-scope');
  await expect(scope.locator('option', { hasText: 'Project · General' })).toHaveCount(1, { timeout: 5000 });
  await scope.selectOption({ label: 'Project · General' });
  await expect(alex).toHaveURL(/\/acme\/m\/messenger\/decisions\?project=/);
  await expect(log.locator(`[data-testid=decision-row][data-decision="${d.id}"]`)).toBeVisible();
  await expect(log.getByTestId('decisions-title')).toHaveText('General');
});

test('(d) a task from the chip — prefilled, linked to its message — with a live card: status and “Take it”', async () => {
  const said = await post(alex, pub.discussionId, `Maria, can you review the pricing page ${RUN} by Friday?`);
  await openChannel(alex, pub.id);
  const c = chip(alex, said);
  await expect(c).toHaveAttribute('data-kind', 'task');
  await within(c, 'extract-chip-open').click();
  const form = alex.getByTestId('extract-form');
  await expect(form.getByTestId('extract-task-title')).toHaveValue(`Review the pricing page ${RUN}`);
  await expect(form.getByTestId('extract-task-assignee')).toHaveValue(mariaId);
  await expect(form.getByTestId('extract-task-due')).not.toHaveValue('');
  await form.getByTestId('extract-task-project').selectOption({ label: 'General' });
  await form.getByTestId('extract-confirm').click();
  const card = cardsOf(alex, said).getByTestId('task-card');
  await expect(card).toBeVisible({ timeout: 5000 });
  await expect(card.getByTestId('task-card-title')).toHaveText(`Review the pricing page ${RUN}`);
  await expect(card.getByTestId('task-card-assignee')).toHaveText('Maria');
  await expect(alex.locator(`[data-testid=extract-made][data-message="${said}"] [data-kind=task]`)).toBeVisible();
  // live: Maria takes nothing, Alex takes it; Maria's card follows
  await card.getByTestId('task-card-take').click();
  await expect(card.getByTestId('task-card-assignee')).toHaveText('Alex', { timeout: 5000 });
  await openChannel(maria, pub.id);
  await expect(cardsOf(maria, said).getByTestId('task-card-assignee')).toHaveText('Alex', { timeout: 5000 });
  // the task knows its message: the page links back
  await cardsOf(alex, said).getByTestId('task-card-open').click();
  await expect(alex.getByTestId('task-page-title')).toHaveText(`Review the pricing page ${RUN}`);
  await expect(alex.getByTestId('task-source-author')).toHaveText('Alex');
  await expect(alex.getByTestId('task-source-text')).toContainText(`review the pricing page ${RUN}`);
});

test('(e) “Create task from message” in a private channel: Maria sees the task, not the message', async () => {
  const said = await post(alex, priv.discussionId, `The secret launch copy ${RUN} needs a rewrite.`);
  await openChannel(alex, priv.id);
  await menuAction(alex, said, 'Create task from message');
  const dialog = alex.getByTestId('task-from-message');
  await expect(dialog.getByTestId('task-from-message-copy')).not.toBeChecked(); // a private conversation's words stay there
  await dialog.getByTestId('task-from-message-title').fill(`Rewrite the launch copy ${RUN}`);
  await dialog.getByTestId('task-from-message-project').selectOption({ label: 'General' });
  await dialog.getByTestId('task-from-message-create').click();
  await expect(alex.getByTestId('undo-toast')).toContainText('Created task');
  const card = cardsOf(alex, said).getByTestId('task-card');
  await expect(card).toBeVisible({ timeout: 5000 });
  await expect(card).toHaveAttribute('data-key', /^GEN-\d+$/, { timeout: 5000 });
  const key = (await card.getAttribute('data-key'))!;

  // Maria: the task is hers to see (General), its source is “a message in a private channel” — no text, no author
  await open(maria, `/acme/m/tasks/t/${key}`);
  await expect(maria.getByTestId('task-page-title')).toHaveText(`Rewrite the launch copy ${RUN}`);
  const source = maria.getByTestId('task-source');
  await expect(source).toHaveAttribute('data-private', 'true');
  await expect(source).toHaveText(/^\s*From a message in a private channel\s*$/);
  await expect(maria.getByTestId('task-page')).not.toContainText(`secret launch copy ${RUN}`);
  const r = await maria.request.get(`/v1/entities/${said}`, { headers: SPACE });
  expect(r.status()).toBe(404);

  // Alex: the message, its author, a way back to it
  await open(alex, `/acme/m/tasks/t/${key}`);
  await expect(alex.getByTestId('task-source-text')).toContainText(`secret launch copy ${RUN}`);
  await alex.getByTestId('task-source-open').click();
  await expect(alex).toHaveURL(new RegExp(`/acme/m/messenger/c/${priv.id}\\?m=${said}$`), { timeout: 5000 });

  // one Undo: the task and its link
  await openChannel(alex, priv.id);
  await menuAction(alex, said, 'Create task from message');
  await alex.getByTestId('task-from-message').getByTestId('task-from-message-create').click();
  await expect(cardsOf(alex, said).getByTestId('task-card')).toHaveCount(2, { timeout: 5000 });
  await undo(alex);
  await expect(cardsOf(alex, said).getByTestId('task-card')).toHaveCount(1, { timeout: 5000 });
});

test('(f) the AI title of a topic: Accept (marked AI), Edit — a person’s title', async () => {
  const first = await post(alex, topics.discussionId, `Quick question: is Oct 14 still realistic ${RUN} for the beta?`);
  const second = await post(alex, topics.discussionId, `@maria the onboarding checklist ${RUN} needs a second pass before we send it`);
  await openChannel(alex, topics.id);
  const topicRow = (id: string) => alex.locator(`[data-testid=messenger-topic-row][data-topic="${id}"]`);
  await expect(topicRow(first).getByTestId('messenger-topic-title')).toHaveText(`Is Oct 14 still realistic ${RUN} for the beta?`);
  await expect(topicRow(first).getByTestId('messenger-topic-title')).toHaveAttribute('data-suggested', 'true');
  await topicRow(first).getByTestId('topic-ai-accept').click();
  await expect(alex).toHaveURL(new RegExp(`/c/${topics.id}$`)); // accepting does not open the topic
  await expect(topicRow(first).getByTestId('messenger-topic-title')).toHaveAttribute('data-ai', 'true', { timeout: 5000 });
  await expect(topicRow(first).getByTestId('topic-ai-title')).toHaveCount(0);
  // Maria sees the accepted title
  await openChannel(maria, topics.id);
  await expect(maria.locator(`[data-testid=messenger-topic-row][data-topic="${first}"]`).getByTestId('messenger-topic-title')).toHaveText(`Is Oct 14 still realistic ${RUN} for the beta?`, { timeout: 5000 });

  // Edit: the topic opens with the suggestion in the editor; a person's change is theirs
  await topicRow(second).getByTestId('topic-ai-edit').click();
  await expect(alex).toHaveURL(new RegExp(`/c/${topics.id}/t/${second}$`));
  const editor = alex.getByTestId('messenger-topic-title-edit');
  await expect(editor).toHaveValue(/^The onboarding checklist/);
  await editor.fill(`Checklist second pass ${RUN}`);
  await editor.press('Enter');
  await expect(alex.getByTestId('messenger-topic-heading')).toHaveText(`Checklist second pass ${RUN}`);
  await expect(alex.getByTestId('messenger-topic-heading')).not.toHaveAttribute('data-ai', 'true');
  await undo(alex);
  await expect(alex.getByTestId('topic-ai-title')).toBeVisible({ timeout: 5000 }); // untitled again: the suggestion is back
});

test('(g) an archived channel offers nothing to write: no chip, no menu items, no Record; the server refuses', async () => {
  const said = await post(alex, pub.discussionId, `Decided: the archive ${RUN} is read only.`);
  await openChannel(alex, pub.id);
  await expect(chip(alex, said)).toBeVisible();
  await alex.getByTestId('messenger-channel-menu').click();
  await alex.getByTestId('messenger-archive').click();
  await expect(alex.getByTestId('messenger-archived')).toBeVisible();
  await expect(chip(alex, said)).toHaveCount(0);
  const r = row(alex, said);
  await r.hover();
  await r.getByTestId('message-more').click();
  await expect(alex.getByTestId('message-slot-action')).toHaveCount(0);
  await alex.keyboard.press('Escape');
  const res = await alex.request.post('/v1/commands/messenger.decision.record', { headers: SPACE, data: { input: { text: 'No', sourceMessageId: said } } });
  expect(res.status()).toBe(409);
  await alex.getByTestId('messenger-decisions-open').click();
  await expect(alex.getByTestId('decisions')).toBeVisible();
  await expect(alex.getByTestId('decisions-record')).toHaveCount(0);
  await expect(alex.getByTestId('decision-menu')).toHaveCount(0);
  await openChannel(alex, pub.id);
  await alex.getByTestId('messenger-restore').click();
  await expect(chip(alex, said)).toBeVisible({ timeout: 5000 });
});
