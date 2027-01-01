/**
 * The public demo in a browser (ADR 0029): one click and a person is in a living workspace; the strip says whose data it is not;
 * what is switched off is not offered; what one visitor writes, another never sees or reaches, and markup stays text; there is nowhere
 * to put a file; after `kolesctl demo reset` an open tab is back at the door, and behind it is a new workspace.
 */
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, test, type Page, type Response } from '@playwright/test';

test.describe.configure({ mode: 'serial' });

const root = path.resolve(import.meta.dirname, '../..');
const RUN = Math.random().toString(36).slice(2, 7);

const slugOf = (p: Page) => new URL(p.url()).pathname.split('/')[1]!;
const online = (p: Page) => expect.poll(() => p.evaluate(() => window.__koles?.store.conn)).toBe('online');
const message = (p: Page, text: string) => p.getByTestId('feed').getByTestId('message').filter({ hasText: text });

async function enter(p: Page): Promise<string> {
  await p.goto('/');
  await p.getByTestId('demo-enter').click();
  await expect(p.getByTestId('demo-banner')).toBeVisible({ timeout: 30_000 });
  await online(p);
  return slugOf(p);
}

/** What the server answers this browser about a space. */
const read = (p: Page, space: string, url: string) => p.evaluate(([s, u]) => fetch(u!, { headers: { 'x-koles-space': s! } }).then(async (r) => ({ status: r.status, text: await r.text() })), [space, url]);

let page: Page;
let space = '';
/** What would mean that somebody's markup ran. */
const dialogs: string[] = [];

test.beforeAll(async ({ browser }) => {
  page = await browser.newPage();
  page.on('dialog', (d) => {
    dialogs.push(d.message());
    void d.dismiss();
  });
});
test.afterAll(() => page.close());

test('the door: one button, no form; behind it a workspace with people, talk and a plan', async () => {
  await page.goto('/');
  await expect(page.getByTestId('demo-enter')).toHaveText('Enter demo');
  await expect(page.getByTestId('demo-terms')).toContainText('Demo data resets every day: next at');
  for (const term of ['opens in this browser only, on this network', 'closes after an hour without you, or four hours', 'Files, email, webhooks']) await expect(page.getByTestId('demo-terms')).toContainText(term);
  await expect(page.getByTestId('login-email')).toHaveCount(0);
  space = await enter(page);
  expect(space).toMatch(/^demo-[0-9a-f]{10}$/);
  await expect(page.getByTestId('demo-banner')).toContainText('Demo — data resets every day');

  await page.goto(`/${space}/m/messenger`);
  await page.getByTestId('messenger-nav-channel-launch').click();
  await expect(message(page, 'could you look at the support training plan')).toBeVisible();
  await page.goto(`/${space}/m/tasks`);
  await page.getByTestId('tasks-nav-project-LAUNCH').click();
  await page.getByTestId('layout-gantt').click();
  await expect(page.getByTestId('gantt')).toContainText('Soft launch with 200 riders');
  await page.goto(`/${space}/inbox`);
  await expect(page.getByText('could you look at the support training plan').first()).toBeVisible();
});

test('what is switched off is not offered: tokens, new spaces, other accounts, leaving', async () => {
  await page.getByTestId('profile-button').click();
  await expect(page.getByTestId('menu-sign-out')).toHaveText('Leave the demo');
  for (const id of ['menu-tokens', 'menu-webhooks', 'menu-modules', 'menu-push']) await expect(page.getByTestId(id)).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.goto(`/${space}/settings/members`);
  await expect(page.getByTestId('member-row')).toHaveCount(6);
  for (const id of ['space-leave', 'member-role-select', 'member-remove']) await expect(page.getByTestId(id)).toHaveCount(0);
  // and by hand it is refused in words
  const r = await page.evaluate(async (s) => (await fetch('/v1/tokens', { method: 'POST', headers: { 'content-type': 'application/json', 'x-koles-space': s }, body: '{"name":"t"}' })).status, space);
  expect(r).toBe(404);
  for (const screen of ['tokens', 'webhooks']) {
    await page.goto(`/${space}/settings/${screen}`);
    await expect(page.getByTestId('demo-off')).toHaveText('This is switched off in the demo.');
  }
});

test('markup is text, and another visitor has a workspace of their own', async ({ browser }) => {
  const evil = `<img src=x onerror="alert(1)"> [link](javascript:alert(2)) ${RUN}`;
  await page.goto(`/${space}/m/messenger`);
  await page.getByTestId('messenger-nav-channel-general').click();
  const box = page.getByTestId('composer-input').last();
  await box.fill(evil);
  await box.press('Enter');
  await expect(message(page, RUN)).toContainText('<img src=x');
  await page.reload();
  await expect(message(page, RUN)).toBeVisible();
  expect(await page.locator('[data-testid=message] img[src="x"], [data-testid=message] a[href^="javascript"]').count()).toBe(0);
  expect(dialogs).toEqual([]);

  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const other = await context.newPage();
  const theirs = await enter(other); // on a phone: the strip is there too
  expect(theirs).not.toBe(space);
  await other.goto(`/${theirs}/search`);
  await expect(other.getByTestId('demo-banner')).toBeVisible();
  const search = `/v1/search?q=${RUN}`;
  await expect.poll(async () => (await read(page, space, search)).text).toContain(RUN);
  expect((await read(other, theirs, search)).text).not.toContain('onerror');
  expect((await read(other, space, '/v1/me')).status).toBe(403);
  await context.close();
});

test('two visitors side by side: nothing one does is seen, found, reached or heard by the other', async ({ browser }) => {
  const contexts = [await browser.newContext(), await browser.newContext()];
  const [ann, bob] = [await contexts[0]!.newPage(), await contexts[1]!.newPage()];
  const [hers, his] = [await enter(ann), await enter(bob)];
  expect(hers).not.toBe(his);
  const secret = `heron${RUN}`;

  // both look at the channel of the same name
  for (const [p, s] of [[ann, hers], [bob, his]] as const) {
    await p.goto(`/${s}/m/messenger`);
    await p.getByTestId('messenger-nav-channel-general').click();
    await online(p);
  }
  const say = async (p: Page, text: string) => {
    const box = p.getByTestId('composer-input').last();
    await box.fill(text);
    await box.press('Enter');
    await expect(message(p, text)).toBeVisible();
  };
  await say(ann, secret);
  await expect.poll(async () => (await read(ann, hers, `/v1/search?q=${secret}`)).text).toContain(secret);
  // what is live is live for its own workspace: his own words come back to him, hers never do
  await say(bob, `bob${RUN}`);
  await bob.reload();
  await expect(message(bob, `bob${RUN}`)).toBeVisible();
  await expect(message(bob, secret)).toHaveCount(0);
  await expect(message(ann, `bob${RUN}`)).toHaveCount(0);
  for (const url of [`/v1/search?q=${secret}`, '/v1/sync/bootstrap', '/v1/sync/changes?since=0']) expect((await read(bob, his, url)).text).not.toContain(secret);

  // by its address, by its name, by the ids of what is in it
  const ids = await ann.evaluate(() => {
    const { session } = window.__koles!.store;
    const all = [...window.__koles!.store.visible().values()];
    return { account: session.accountId, tenant: session.tenantId, message: all.find((e) => e.type === 'core.message')!.id, task: all.find((e) => e.type === 'tasks.task')!.id };
  });
  for (const url of ['/v1/me', '/v1/sync/bootstrap', `/v1/entities/${ids.task}`]) expect([url, (await read(bob, hers, url)).status]).toEqual([url, 403]);
  for (const id of Object.values(ids)) expect((await read(bob, his, `/v1/entities/${id}`)).status).toBe(404);
  await bob.goto(`/${hers}/m/messenger`);
  await expect(bob.getByText(secret)).toHaveCount(0);
  await expect(bob.getByTestId('feed')).toHaveCount(0);
  const send = (command: string, input: unknown) => bob.evaluate(async ([s, c, i]) => (await fetch(`/v1/commands/${c as string}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-koles-space': s as string }, body: JSON.stringify({ input: i }) })).status, [his, command, input]);
  expect(await send('messenger.dm.open', { memberIds: [ids.account] })).toBe(400);
  expect(await send('core.message.post', { subjectId: ids.task, body: 'hello' })).toBe(400);
  expect(await send('core.invite.create', { email: 'bob@example.com', role: 'member' })).toBe(403);

  // his own cookie is out of reach of any script, and is sent to no other site
  const cookies = (await contexts[1]!.cookies()).filter((c) => c.name.includes('session_token'));
  expect(cookies.length).toBeGreaterThan(0);
  for (const c of cookies) expect(c).toMatchObject({ httpOnly: true, sameSite: 'Strict' });
  expect(Math.max(...cookies.map((c) => c.expires)) - Date.now() / 1000).toBeLessThanOrEqual(4 * 3600);
  expect(await bob.evaluate(() => document.cookie)).toBe('');
  await Promise.all(contexts.map((c) => c.close()));
});

test('there is nowhere to put a file, and the server takes none', async () => {
  await page.goto(`/${space}/m/messenger`);
  await page.getByTestId('messenger-nav-channel-general').click();
  await expect(page.getByTestId('composer-input').last()).toBeVisible();
  await expect(page.getByTitle('Attach files')).toHaveCount(0);
  await expect(page.locator('input[type=file]')).toHaveCount(0);
  await expect(page.getByTestId('composer-record')).toHaveCount(0);
  await page.goto(`/${space}/m/tasks`);
  await page.getByTestId('tasks-nav-project-LAUNCH').click();
  await page.getByTestId('layout-list').click();
  const task = page.locator('[data-testid=task-row][data-title="Train the support team"]');
  await task.hover();
  await expect(task.getByTestId('task-attachments-toggle')).toHaveCount(0);
  await task.dblclick();
  await expect(page.locator('input[type=file]')).toHaveCount(0);
  const taken = await page.evaluate(async (s) => {
    const store = window.__koles!.store;
    const parent = [...store.visible().values()].find((e) => e.type === 'tasks.task')!.id;
    const r = await fetch(`/v1/files?parent=${parent}&name=a.png`, { method: 'POST', headers: { 'content-type': 'image/png', 'x-koles-space': s }, body: new Uint8Array([137, 80, 78, 71]) });
    return [r.status, await r.text()];
  }, space);
  expect(taken).toEqual([404, expect.stringContaining('switched off in the demo')]);
});

test('the app names only what is of its workspace, so nothing a visitor does is refused: tasks, a project, a plan, a channel, a thread, a direct message', async () => {
  const refused: string[] = [];
  const note = (r: Response) => void (r.request().method() === 'POST' && r.status() >= 400 && refused.push(`${r.status()} ${new URL(r.url()).pathname}`));
  page.on('response', note);
  await page.goto(`/${space}/m/tasks`);
  await page.getByTestId('tasks-nav-project-LAUNCH').click();
  await page.getByTestId('layout-list').click();
  const add = page.getByTestId('task-input').first();
  await add.fill(`Call the press ${RUN} #press${RUN}`);
  await add.press('Enter');
  await expect(page.locator(`[data-testid=task-row][data-title^="Call the press ${RUN}"]`)).toBeVisible();
  await page.getByTestId('layout-gantt').click();
  await page.locator('[data-gantt-toggle=baseline]').click();
  await page.getByTestId('baseline-keep').click();
  await expect(page.getByTestId('undo-toast')).toContainText('Kept the plan');
  await page.getByTestId('nav-new-project').click();
  await page.getByTestId('project-name').fill(`Trip ${RUN}`);
  await page.getByTestId('project-key').fill('TRIP');
  await page.getByTestId('project-dialog').locator('[data-preset=development]').click();
  await page.getByTestId('project-save').click();
  await expect(page).toHaveURL(/\/m\/tasks\/p\/TRIP\//);

  await page.goto(`/${space}/m/messenger`);
  await page.getByTestId('messenger-new-channel').click();
  await page.getByTestId('messenger-new-channel-name').fill(`c-${RUN}`);
  await page.getByTestId('messenger-new-channel-chat').check();
  await page.getByTestId('messenger-new-channel-create').click();
  const say = async (input: string, text: string) => {
    await page.getByTestId(input).last().fill(text);
    await page.getByTestId(input).last().press('Enter');
  };
  await expect(page.getByTestId('messenger-new-channel-dialog')).toHaveCount(0);
  await expect(message(page, 'Build 42 is out')).toHaveCount(0); // the new channel is open
  await say('composer-input', `root ${RUN}`);
  await message(page, `root ${RUN}`).hover();
  await message(page, `root ${RUN}`).getByTestId('message-reply').click();
  await say('thread-composer-input', `reply ${RUN}`);
  await expect(message(page, `root ${RUN}`).getByTestId('reply-count')).toHaveText('1 reply');
  await page.keyboard.press('Escape');
  await page.getByTestId('messenger-new-dm').click();
  await page.getByTestId('messenger-new-dm-dialog').getByRole('checkbox').first().check();
  await page.getByTestId('messenger-new-dm-open').click();
  await expect(page.getByTestId('messenger-new-dm-dialog')).toHaveCount(0);
  await expect(message(page, `root ${RUN}`)).toHaveCount(0); // and now the conversation
  await say('composer-input', `direct ${RUN}`);
  await expect(message(page, `direct ${RUN}`)).toBeVisible();

  await expect.poll(() => page.evaluate(() => window.__koles!.store.pending.length)).toBe(0);
  const mine = await page.evaluate((run) => {
    const { store } = window.__koles!;
    const made = [...store.visible().values()].filter((e) => ['tasks.task', 'tasks.project', 'messenger.channel', 'core.message'].includes(e.type) && JSON.stringify([e.title, e.data]).includes(run));
    return { all: made.length, strange: made.filter((e) => !e.id.startsWith(store.session.tenantId.slice(0, 13))).map((e) => `${e.type} ${e.title}`) };
  }, RUN);
  expect(mine.all).toBeGreaterThan(5);
  expect(mine.strange).toEqual([]);
  expect(refused).toEqual([]);
  page.off('response', note);
});

test('kolesctl demo reset: the open tab is at the door again, and behind it is a new workspace', async () => {
  const DATABASE_URL = `postgres://postgres@localhost:${process.env.KOLES_PG_PORT ?? 54329}/koles_e2e_demo`;
  const { stdout } = await promisify(execFile)(process.execPath, ['packages/cli/src/main.ts', 'demo', 'reset'], { cwd: root, env: { ...process.env, DATABASE_URL } });
  expect(stdout).toContain('new workspaces are ready');
  await expect(page.getByTestId('demo-enter')).toBeVisible({ timeout: 15_000 });
  await page.getByTestId('demo-enter').click();
  await expect(page.getByTestId('demo-banner')).toBeVisible({ timeout: 30_000 });
  expect(slugOf(page)).not.toBe(space);
  await page.goto(`/${slugOf(page)}/m/messenger`);
  await page.getByTestId('messenger-nav-channel-general').click();
  await expect(message(page, 'Build 42 is out')).toBeVisible();
  await expect(message(page, RUN)).toHaveCount(0);
  // the caches of the first life are gone from this browser: there is one, and the texts kept in it
  const caches = (await page.evaluate(() => indexedDB.databases())).flatMap((d) => (d.name?.startsWith('koles:') ? [d.name] : []));
  expect(caches.filter((n) => !n.endsWith(':kept'))).toHaveLength(1);
  expect(caches).toHaveLength(2);
});
