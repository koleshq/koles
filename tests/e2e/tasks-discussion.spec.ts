/**
 * Tasks T1 (plan § T1, D19, D28, D39; ADR 0009, ADR 0018 §1–3, ADR 0020) in a real browser, Alex and Maria:
 * (a) the Discussion tab of a task is the core's discussion bound to it — written in the tab, @Maria gets it in her inbox,
 *     she reads it in her own tab, the Overview shows the latest messages, the tab counts them;
 * (b) Linked context: a message dragged from a channel (another pane, D39) and dropped on the task → linked (Undo toast),
 *     the task's card under the message in the channel, “Open source” → the message in its channel (`?m=`), unlink with
 *     Undo; a message of a private channel is “A message in a private channel” to Maria, nothing of it;
 * (c) “Unblocked”: Alex closes the blocker → Maria's inbox, section Tasks, “Unblocked — KEY is done”, live; reopened →
 *     it is gone;
 * (d) a cycle's page has its “Retro & discussion”;
 * (e) a reminder that goes off is in the inbox (section Tasks) as well as the toast.
 */
import { expect, test, type Page } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';
import { command, freshKey, meId } from './tasks-helpers.ts';

test.describe.configure({ mode: 'serial' });

let alex: Page, maria: Page;
let mariaId = '';
const KEY = freshKey('D');
const RUN = Math.random().toString(36).slice(2, 7);
let project = '';
let pub = { id: '', discussionId: '' };
let priv = { id: '', discussionId: '' };

const panes = (p: Page) => p.getByTestId('pane');
const pane = (p: Page, i: number) => panes(p).nth(i);
const inboxRow = (p: Page, text: string) => p.locator('[data-testid=inbox-section][data-section=tasks] [data-testid=inbox-row]').filter({ hasText: text });

async function open(p: Page, path: string) {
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

async function post(p: Page, discussionId: string, body: string) {
  return p.evaluate(
    async ({ d, b }) => {
      const id = crypto.randomUUID();
      await window.__koles!.store.runBatch([{ command: 'core.message.post', input: { id, discussionId: d, body: b } }]);
      return id;
    },
    { d: discussionId, b: body },
  );
}

async function newTask(title: string, extra: Record<string, unknown> = {}) {
  const id = crypto.randomUUID();
  const r = await command<{ key: string }>(alex, 'tasks.task.create', { id, title, projectId: project, ...extra });
  return { id, key: r.key };
}

test.beforeAll(async ({ browser }) => {
  ({ page: alex } = await newSession(browser, EMAIL.Alex));
  ({ page: maria } = await newSession(browser, EMAIL.Maria));
  for (const p of [alex, maria]) await p.setViewportSize({ width: 1600, height: 900 });
  mariaId = await meId(maria);
  project = crypto.randomUUID();
  await command(alex, 'tasks.project.create', { id: project, name: `Talk ${KEY}`, key: KEY, preset: 'simple' });
  await expect(alex.getByTestId('conn')).toHaveText('online');
  pub = await createChannel(alex, { name: `t1-${RUN}`, mode: 'chat', memberIds: [mariaId] });
  priv = await createChannel(alex, { name: `t1-private-${RUN}`, mode: 'chat', isPrivate: true });
});

test.afterAll(async () => {
  await alex.context().close();
  await maria.context().close();
});

test('(a) the Discussion tab is the task’s own discussion: a mention reaches Maria’s inbox, she reads it, the Overview previews it', async () => {
  const t = await newTask(`Plan the launch ${RUN}`);
  await open(alex, `/acme/m/tasks/t/${t.key}`);
  await expect(alex.getByTestId('recent-messages')).toContainText('No messages yet.');
  await alex.getByTestId('tab-discussion').click();
  await expect(alex).toHaveURL(new RegExp(`/m/tasks/t/${t.key}/discussion$`));
  await expect(alex.getByTestId('object-discussion')).toHaveAttribute('data-subject', t.id);

  const input = alex.getByTestId('composer-input');
  await input.fill('Can you check the copy, @Ma');
  const picker = alex.getByTestId('mention-picker');
  await expect(picker.getByRole('option', { selected: true })).toHaveAccessibleName('Maria');
  await input.press('Enter');
  await input.pressSequentially(`before Friday ${RUN}?`);
  await expect(input).toHaveValue(`Can you check the copy, @Maria before Friday ${RUN}?`);
  await input.press('Enter');
  const mine = alex.getByTestId('feed').getByTestId('message').filter({ hasText: `before Friday ${RUN}` });
  await expect(mine).toBeVisible();
  await expect(alex.getByTestId('tab-discussion-count')).toHaveText('1', { timeout: 5000 });

  // one object (ADR 0009): the message belongs to the discussion bound to the task
  const bound = await alex.evaluate((taskId) => {
    const all = [...window.__koles!.store.visible().values()];
    const d = all.find((e) => e.type === 'core.discussion' && (e.data as { subjectId?: string }).subjectId === taskId);
    const m = all.find((e) => e.type === 'core.message' && (e.data as { body: string }).body.includes('before Friday'));
    return { discussion: d?.id ?? null, of: (m?.data as { discussionId?: string } | undefined)?.discussionId ?? null };
  }, t.id);
  expect(bound.discussion).not.toBeNull();
  expect(bound.of).toBe(bound.discussion);

  // Maria: the mention is in her inbox; opening it opens the task; its tab has the message
  await open(maria, '/acme/inbox');
  const mention = maria.locator('[data-testid=inbox-section][data-section=mentions] [data-testid=inbox-row]').filter({ hasText: `Plan the launch ${RUN}` });
  await expect(mention).toBeVisible({ timeout: 5000 });
  await mention.click(); // opens its object: the task
  await expect(maria).toHaveURL(new RegExp(`/m/tasks/t/${t.key}`), { timeout: 5000 });
  await expect(maria.getByTestId('recent-message').filter({ hasText: `before Friday ${RUN}` })).toBeVisible({ timeout: 5000 });
  await maria.getByTestId('open-discussion').click();
  await expect(maria).toHaveURL(new RegExp(`/m/tasks/t/${t.key}/discussion$`));
  const hers = maria.getByTestId('feed').getByTestId('message').filter({ hasText: `before Friday ${RUN}` });
  await expect(hers.locator(`[data-mention="${mariaId}"]`)).toHaveText('@Maria');
  await maria.getByTestId('composer-input').fill(`On it ${RUN}`);
  await maria.getByTestId('composer-input').press('Enter');
  await expect(alex.getByTestId('feed').getByTestId('message').filter({ hasText: `On it ${RUN}` })).toBeVisible({ timeout: 5000 });

  // the Overview shows the latest messages
  await alex.getByTestId('tab-overview').click();
  await expect(alex).toHaveURL(new RegExp(`/m/tasks/t/${t.key}$`));
  await expect(alex.getByTestId('recent-message')).toHaveCount(2);
  await expect(alex.getByTestId('recent-message').last()).toContainText(`On it ${RUN}`);
});

test('(b) Linked context: a message dragged from a channel onto the task; Open source; unlink with Undo; private for Maria', async () => {
  const t = await newTask(`Fix the pricing page ${RUN}`);
  const said = await post(alex, pub.discussionId, `The pricing page still shows the old plans ${RUN}`);
  await open(alex, `/acme/m/tasks/t/${t.key}`);
  await expect(alex.getByTestId('linked-empty')).toBeVisible();
  // the channel beside it (a split, D39)
  await alex.evaluate((path) => window.__kolesWorkspace!.split(undefined, path), `/m/messenger/c/${pub.id}`);
  await expect(panes(alex)).toHaveCount(2);
  const r = pane(alex, 1).locator(`[data-msg="${said}"]`);
  await expect(r).toBeVisible({ timeout: 5000 });
  await r.hover();
  await r.getByTestId('message-drag').dragTo(pane(alex, 0).getByTestId('linked-drop'));
  await expect(alex.getByTestId('undo-toast')).toContainText(`Linked a message to ${t.key}`, { timeout: 5000 });
  const linked = pane(alex, 0).locator(`[data-testid=linked-message][data-linked="${said}"]`);
  await expect(linked.getByTestId('linked-text')).toContainText(`still shows the old plans ${RUN}`);
  await expect(linked.getByTestId('linked-author')).toHaveText('Alex');
  // the channel shows the task's card under the message (the relation goes both ways in the graph)
  await expect(pane(alex, 1).locator(`[data-testid=message-source-cards][data-message="${said}"] [data-testid=task-card]`)).toBeVisible({ timeout: 5000 });

  // unlink → Undo brings it back
  await linked.hover();
  await linked.getByTestId('linked-unlink').click();
  await expect(linked).toHaveCount(0);
  await expect(alex.getByTestId('undo-toast')).toContainText(`Removed a linked message from ${t.key}`);
  await alex.getByTestId('undo-toast-undo').click();
  await expect(linked).toBeVisible({ timeout: 5000 });

  // Open source → the message in its channel (?m=)
  await linked.getByTestId('linked-open').click();
  await expect(alex).toHaveURL(new RegExp(`/acme/m/messenger/c/${pub.id}\\?m=${said}$`), { timeout: 5000 });
  await expect(alex.locator(`[data-focused] [data-msg="${said}"]`).first()).toBeInViewport({ timeout: 5000 });

  // a message of Alex's private channel: Maria sees that there is one, nothing of it
  const secret = await post(alex, priv.discussionId, `Secret numbers ${RUN}`);
  await command(alex, 'tasks.task.linkMessage', { taskId: t.id, messageId: secret });
  await open(maria, `/acme/m/tasks/t/${t.key}`);
  const hidden = maria.locator(`[data-testid=linked-message][data-linked="${secret}"]`);
  await expect(hidden).toHaveAttribute('data-private', 'true', { timeout: 5000 });
  await expect(hidden.getByTestId('linked-private')).toHaveText('A message in a private channel');
  await expect(maria.getByTestId('task-page')).not.toContainText(`Secret numbers ${RUN}`);
  await expect(maria.locator(`[data-testid=linked-message][data-linked="${said}"]`).getByTestId('linked-text')).toContainText(`old plans ${RUN}`);
});

test('(c) “Unblocked”: the blocker done → Maria’s inbox, section Tasks, live; reopened → gone', async () => {
  const blocker = await newTask(`Ship the API ${RUN}`);
  const blocked = await newTask(`Wire the app ${RUN}`, { assigneeId: mariaId });
  await command(alex, 'tasks.dependency.add', { from: blocker.id, to: blocked.id, type: 'blocks' });
  await open(maria, '/acme/inbox');
  await open(alex, `/acme/m/tasks/t/${blocker.key}`);
  await alex.getByTestId('task-menu').click();
  await alex.locator('[data-menu=done]').click();
  const note = inboxRow(maria, `Wire the app ${RUN}`);
  await expect(note).toBeVisible({ timeout: 5000 });
  await expect(note.getByTestId('inbox-row-title')).toHaveText(`Unblocked — ${blocker.key} is done`);
  // blocked again: the note is withdrawn, live
  await alex.getByTestId('task-menu').click();
  await alex.locator('[data-menu=done]').click(); // Reopen
  await expect(note).toHaveCount(0, { timeout: 5000 });
});

test('(d) a cycle’s page has its own discussion — “Retro & discussion”', async () => {
  const devKey = freshKey('C');
  const pid = (await command<{ id: string }>(alex, 'tasks.project.create', { name: `Cycles ${devKey}`, key: devKey, preset: 'development' })).id;
  await open(alex, '/acme/m/tasks/today');
  // the rhythm plans its cycles ahead (ADR 0015 §2)
  const cycleOf = () =>
    alex.evaluate((p) => {
      const all = [...window.__koles!.store.visible().values()];
      const cad = (all.find((e) => e.id === p)?.data as { cadenceId?: string | null } | undefined)?.cadenceId;
      return cad ? (all.find((e) => e.type === 'tasks.cycle' && (e.data as { cadenceId?: string }).cadenceId === cad)?.id ?? null) : null;
    }, pid);
  await expect.poll(cycleOf, { timeout: 10_000 }).not.toBeNull();
  const cycleId = (await cycleOf())!;
  await open(alex, `/acme/m/tasks/cycle/${cycleId}`);
  await expect(alex.getByTestId('cycle-page')).toBeVisible();
  await expect(alex.getByTestId('tab-discussion')).toContainText('Retro & discussion');
  await alex.getByTestId('tab-discussion').click();
  await expect(alex).toHaveURL(new RegExp(`/m/tasks/cycle/${cycleId}/discussion$`));
  await alex.getByTestId('composer-input').fill(`Retro: ship smaller ${RUN}`);
  await alex.getByTestId('composer-input').press('Enter');
  await expect(alex.getByTestId('feed').getByTestId('message').filter({ hasText: `ship smaller ${RUN}` })).toBeVisible();
  await expect(alex.getByTestId('tab-discussion-count')).toHaveText('1', { timeout: 5000 });
  await alex.getByTestId('tab-overview').click();
  await expect(alex.getByTestId('cycle-overview')).toBeVisible();
});

test('(e) a reminder that goes off: in the inbox, section Tasks, and the toast', async () => {
  test.setTimeout(180_000);
  const t = await newTask(`Call the printer ${RUN}`);
  await open(alex, '/acme/inbox');
  // due already: the job `remind` (every minute) fires it
  await command(alex, 'tasks.reminder.create', { taskId: t.id, remindAt: new Date(Date.now() - 60_000).toISOString() });
  await expect(alex.getByTestId('reminder-toast')).toContainText(`Reminder: Call the printer ${RUN}`, { timeout: 150_000 });
  const item = inboxRow(alex, `Call the printer ${RUN}`);
  await expect(item).toHaveCount(1, { timeout: 5000 });
  await expect(item.getByTestId('inbox-row-title')).toHaveText('Reminder you set');
});
