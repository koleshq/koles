/**
 * The messenger's Objects section (D31, mod-messenger-ux «Навигация», ADR 0009) in a real browser, Alex and Maria:
 * a message written in a task's Discussion tab (Alex, @Maria) puts the task into Chats → Objects — unread and bold for
 * Maria; she opens it from there and lands in the task's own Discussion tab (`t/KEY/discussion`), the count gone; back —
 * the messenger's view of the same discussion (`o/<id>`), her answer there reaches Alex's tab live, “Open in Tasks” opens
 * the task. Reading in the task's tab (4 s at its end) clears the Objects count live (`slots.discussionSeen`). A task
 * Maria cannot see never shows in her Objects, whatever its discussion says.
 */
import { expect, test, type Page } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';
import { command, freshKey, meId } from './tasks-helpers.ts';

test.describe.configure({ mode: 'serial' });

let alex: Page, maria: Page;
let mariaId = '';
const KEY = freshKey('O');
const RUN = Math.random().toString(36).slice(2, 7);
let project = '';

const objects = (p: Page) => p.locator('[data-sidebar-section=objects]');
const row = (p: Page, subjectId: string) => p.getByTestId(`messenger-nav-object-${subjectId}`);
const count = (p: Page, subjectId: string) => p.getByTestId(`messenger-nav-object-${subjectId}-count`);

async function open(p: Page, path: string) {
  await p.waitForTimeout(300); // a pending save of the workspace lands first
  await p.evaluate(() => window.__koles?.store.setLocal('workspace', undefined));
  await p.goto(path);
  await expect(p.getByTestId('conn')).toHaveText('online');
}

async function newTask(title: string, projectId: string | null) {
  const id = crypto.randomUUID();
  const r = await command<{ key: string }>(alex, 'tasks.task.create', { id, title, projectId });
  return { id, key: r.key };
}

/** The discussion bound to an object, from the page's store. */
const discussionOf = (p: Page, subjectId: string) =>
  p.evaluate((s) => [...window.__koles!.store.visible().values()].find((e) => e.type === 'core.discussion' && (e.data as { subjectId?: string }).subjectId === s)?.id ?? null, subjectId);

test.beforeAll(async ({ browser }) => {
  ({ page: alex } = await newSession(browser, EMAIL.Alex));
  ({ page: maria } = await newSession(browser, EMAIL.Maria));
  for (const p of [alex, maria]) await p.setViewportSize({ width: 1600, height: 900 });
  mariaId = await meId(maria);
  project = crypto.randomUUID();
  await command(alex, 'tasks.project.create', { id: project, name: `Objects ${KEY}`, key: KEY, preset: 'simple' });
});

test.afterAll(async () => {
  await alex.context().close();
  await maria.context().close();
});

test('a message in a task’s Discussion tab shows in Chats → Objects and opens from there', async () => {
  const t = await newTask(`Plan the launch ${RUN}`, project);
  await open(alex, `/acme/m/tasks/t/${t.key}/discussion`);
  await expect(alex.getByTestId('object-discussion')).toHaveAttribute('data-subject', t.id);
  const input = alex.getByTestId('composer-input');
  await input.fill('Can you check the copy, @Ma');
  await expect(alex.getByTestId('mention-picker').getByRole('option', { selected: true })).toHaveAccessibleName('Maria');
  await input.press('Enter');
  await input.pressSequentially(`before Friday ${RUN}?`);
  await input.press('Enter');
  await expect(alex.getByTestId('feed').getByTestId('message').filter({ hasText: `before Friday ${RUN}` })).toBeVisible();
  await expect.poll(() => discussionOf(alex, t.id), { timeout: 5000 }).not.toBeNull();
  const discussionId = (await discussionOf(alex, t.id))!;

  // Maria: Chats → Objects has the task, unread (bold, 1)
  await open(maria, '/acme/m/messenger');
  await expect(maria.getByTestId('sidebar-section-objects')).toHaveText(/objects/i);
  const hers = row(maria, t.id);
  await expect(hers).toBeVisible({ timeout: 5000 });
  await expect(hers).toContainText(`${t.key} Plan the launch ${RUN}`);
  await expect(count(maria, t.id)).toHaveText('1');
  await expect(hers.locator('[data-unread]')).toHaveCount(1);

  // she opens it from there: the task's own Discussion tab (its module shows it, `slots.discussionViews`); read — no count
  await hers.click();
  await expect(maria).toHaveURL(new RegExp(`/m/tasks/t/${t.key}/discussion$`), { timeout: 5000 });
  const msg = maria.getByTestId('feed').getByTestId('message').filter({ hasText: `before Friday ${RUN}` });
  await expect(msg).toBeVisible({ timeout: 5000 });
  await expect(msg.locator(`[data-mention="${mariaId}"]`)).toHaveText('@Maria');

  // back: the messenger's own view of it (`o/<id>`) — the same discussion, “Open in Tasks”; the row is read now
  await maria.goBack();
  await expect(maria).toHaveURL(new RegExp(`/m/messenger/o/${discussionId}(\\?|$)`));
  await expect(maria.getByTestId('messenger-object-title')).toHaveText(`${t.key} Plan the launch ${RUN}`);
  await expect(maria.getByTestId('feed').getByTestId('message').filter({ hasText: `before Friday ${RUN}` })).toBeVisible({ timeout: 5000 });
  await expect(count(maria, t.id)).toHaveCount(0, { timeout: 5000 });
  await expect(hers.locator('[data-unread]')).toHaveCount(0);

  // her answer, written there, is the task's: Alex sees it in his tab live
  await maria.getByTestId('composer-input').fill(`On it ${RUN}`);
  await maria.getByTestId('composer-input').press('Enter');
  await expect(alex.getByTestId('feed').getByTestId('message').filter({ hasText: `On it ${RUN}` })).toBeVisible({ timeout: 5000 });
  // “Open in Tasks” — the task itself, in its module
  await maria.getByTestId('messenger-object-open').click();
  await expect(maria).toHaveURL(new RegExp(`/m/tasks/t/${t.key}$`), { timeout: 5000 });
});

test('reading in the task’s Discussion tab clears the Objects count live', async () => {
  const t = await newTask(`Pick the venue ${RUN}`, project);
  await command(maria, 'core.message.post', { id: crypto.randomUUID(), subjectId: t.id, body: `Alex, which venue ${RUN}?`, mentions: [await meId(alex)] });
  await open(alex, '/acme/m/messenger');
  await expect(count(alex, t.id)).toHaveText('1', { timeout: 5000 });
  // the task's tab beside the sidebar (a split): read to its end there — Objects says read, live
  await alex.evaluate((path) => window.__kolesWorkspace!.split(undefined, path), `/m/tasks/t/${t.key}/discussion`);
  await expect(alex.getByTestId('pane')).toHaveCount(2);
  await expect(alex.getByTestId('pane').nth(1).getByTestId('feed').getByTestId('message').filter({ hasText: `which venue ${RUN}` })).toBeVisible({ timeout: 5000 });
  await expect(count(alex, t.id)).toHaveText('1'); // not yet: 4 s at the end first
  await expect(count(alex, t.id)).toHaveCount(0, { timeout: 10_000 });
  await expect(row(alex, t.id).locator('[data-unread]')).toHaveCount(0);
});

test('a task Maria cannot see never shows in her Objects', async () => {
  const mine = await newTask(`Private plan ${RUN}`, null); // no project: Alex's own
  const seen = await newTask(`Shared plan ${RUN}`, project);
  // both discussions name Maria; the core mentions only who sees the discussion
  for (const s of [mine, seen]) await command(alex, 'core.message.post', { id: crypto.randomUUID(), subjectId: s.id, body: `Maria, look ${RUN}`, mentions: [mariaId] });
  await open(maria, '/acme/m/messenger');
  await expect(row(maria, seen.id)).toBeVisible({ timeout: 5000 });
  await expect(objects(maria)).not.toContainText(`Private plan ${RUN}`);
  await expect(row(maria, mine.id)).toHaveCount(0);
  // Alex, who sees both, has both
  await open(alex, '/acme/m/messenger');
  await expect(row(alex, mine.id)).toBeVisible({ timeout: 5000 });
  await expect(row(alex, seen.id)).toBeVisible();
});
