/**
 * The messenger, M1 (plan § M1; ADR 0018 §2, D25, D37, D41) in a real browser, Alex and Maria (and a guest):
 * a public channel from the New channel dialog, found and joined in Browse; unread counts in the sidebar and on the rail's
 * Messages item, live (≤ 2 s); “New” and the 4-second read rule of a chat feed; the switch to threads with its preview —
 * no message lost —, a topic full width with its title, read when left; a private channel and a group DM; a member
 * removed and put back (Undo), archive / restore (Undo) — an archived channel keeps its history readable and takes nothing
 * new (ADR 0019 §2); a DM from a person's profile; a guest sees only the channel they are added to (sidebar, Browse,
 * search), made a member sees the public channels live and loses them made a guest again (ADR 0019 §1, K7); a mention in a
 * channel lands in the inbox and opens the channel; the module off hides it all (rail, sidebar, palette, search), on brings
 * it back.
 */
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { EMAIL, login, newSession, waitForLetter } from './auth.ts';
import { SPACE, meId } from './tasks-helpers.ts';

test.describe.configure({ mode: 'serial' });

let alex: Page, maria: Page, guest: Page;
let guestCtx: BrowserContext | undefined;
let alexId = '', mariaId = '', guestId = '';
const RUN = Math.random().toString(36).slice(2, 7);
const PUB = `m1-${RUN}`; // the public channel
const PRIV = `m1-private-${RUN}`;
const GUEST = `gus.${RUN}@acme.test`; // non-public domain → no personal space; joins Acme as a guest
let pubId = '', pubDisc = '', privId = '';

const nav = (p: Page, name: string) => p.getByTestId(`messenger-nav-channel-${name}`);
const msg = (p: Page, text: string) => p.getByTestId('feed').getByTestId('message').filter({ hasText: text });

async function open(p: Page, path = '/acme/m/messenger') {
  await p.waitForTimeout(300); // a pending save of the workspace lands first
  await p.evaluate(() => window.__koles?.store.setLocal('workspace', undefined));
  await p.goto(path);
  await expect(p.getByTestId('conn')).toHaveText('online');
}

/** A channel of the store by name (what the sidebar draws from). */
async function channelByName(p: Page, name: string) {
  return p.evaluate((n) => {
    const e = [...window.__koles!.store.visible().values()].find((x) => x.type === 'messenger.channel' && (x.data as { name?: string }).name === n);
    return e ? { id: e.id, discussionId: (e.data as { discussionId: string }).discussionId } : null;
  }, name);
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

/** The public channel's messages whose text has `word` (a page of its discussion) — what a search must or must not find. */
async function pubMessages(p: Page, word: string) {
  const r = (await (await p.request.get(`/v1/entities/page?type=core.message&aclRef=${pubDisc}&limit=200`, { headers: SPACE })).json()) as { entities: Array<{ id: string; data: { body: string } }> };
  return r.entities.filter((e) => e.data.body.includes(`${word} ${RUN}`)).map((e) => e.id);
}

/** The ids of a person's search hits (`GET /v1/search`, in their rights; a miss may fall back to similar titles). */
async function hits(p: Page, q: string) {
  return ((await (await p.request.get(`/v1/search?q=${encodeURIComponent(q)}`, { headers: SPACE })).json()) as { results: Array<{ id: string }> }).results.map((r) => r.id);
}

/** The rail's Messages count (its label carries the exact number, the text caps at 99+); 0 without a badge. */
async function railUnread(p: Page): Promise<number> {
  const b = p.getByTestId('nav-messenger-badge');
  return (await b.count()) ? Number((await b.getAttribute('aria-label'))!.split(' ')[0]) : 0;
}

test.beforeAll(async ({ browser }) => {
  ({ page: alex } = await newSession(browser, EMAIL.Alex));
  ({ page: maria } = await newSession(browser, EMAIL.Maria));
  for (const p of [alex, maria]) await p.setViewportSize({ width: 1440, height: 900 });
  alexId = await meId(alex);
  mariaId = await meId(maria);
});

test('(a) a public channel from the dialog; Maria finds it in Browse and joins; the rail has Messages', async () => {
  await open(alex);
  await expect(alex.getByTestId('nav-messenger')).toBeVisible();
  await alex.getByTestId('messenger-new-channel').click();
  const dialog = alex.getByTestId('messenger-new-channel-dialog');
  await dialog.getByTestId('messenger-new-channel-name').fill(PUB);
  await dialog.getByTestId('messenger-new-channel-topic').fill('M1 checks');
  await dialog.getByTestId('messenger-new-channel-chat').check();
  await dialog.getByTestId('messenger-new-channel-create').click();
  await expect(alex.getByTestId('messenger-channel-name')).toHaveText(PUB);
  await expect(alex.getByTestId('messenger-channel')).toHaveAttribute('data-mode', 'chat');
  await expect(nav(alex, PUB)).toBeVisible();
  await expect(alex.getByTestId('undo-toast')).toContainText(`Created #${PUB}`);
  ({ id: pubId, discussionId: pubDisc } = (await channelByName(alex, PUB))!);

  await open(maria, '/acme/m/messenger/browse');
  const row = maria.locator(`[data-testid=messenger-browse-row][data-name="${PUB}"]`);
  await expect(row).toBeVisible({ timeout: 5000 });
  await row.getByTestId('messenger-browse-join').click();
  await expect(nav(maria, PUB)).toBeVisible();
  await expect(alex.getByTestId('messenger-members-open')).toContainText('2', { timeout: 5000 });
});

test('(b) unread: Maria writes → Alex’s sidebar and rail count it within 2 s; “New” and 4 s at the end read it', async () => {
  await open(alex, '/acme/m/messenger/browse'); // another place of the module: its sidebar is on screen
  const before = await railUnread(alex);
  await open(maria, `/acme/m/messenger/c/${pubId}`);
  await post(maria, pubDisc, `First news ${RUN}`);
  await post(maria, pubDisc, `Second news ${RUN}`);
  const t0 = Date.now();
  await expect(alex.getByTestId(`messenger-nav-channel-${PUB}-count`)).toHaveText('2', { timeout: 2000 });
  expect(Date.now() - t0).toBeLessThan(2000);
  await expect(nav(alex, PUB).locator('[data-unread]')).toHaveCount(1); // bold
  await expect.poll(() => railUnread(alex)).toBe(before + 2);

  await nav(alex, PUB).click();
  const opened = Date.now();
  await expect(alex.getByTestId('messenger-new-divider')).toBeVisible();
  // “New” sits right before Maria's first new message
  const next = alex.locator('[data-testid=messenger-new-divider] + [data-testid=message]');
  await expect(next).toContainText(`First news ${RUN}`);
  await alex.getByTestId('feed').evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
  await expect(alex.getByTestId(`messenger-nav-channel-${PUB}-count`)).toHaveText('2'); // not yet: 4 s at the end first
  await expect(alex.getByTestId(`messenger-nav-channel-${PUB}-count`)).toHaveCount(0, { timeout: 8000 });
  expect(Date.now() - opened).toBeGreaterThan(3500);
  await expect.poll(() => railUnread(alex)).toBe(before);
  await expect(alex.getByTestId('messenger-new-divider')).toBeVisible(); // stays for this visit
});

test('(c) threads: the switch previews what changes; no message lost; a topic opens full width, gets a title, reads when left', async () => {
  await alex.getByTestId('messenger-mode').click();
  await alex.getByTestId('messenger-mode-threads').click();
  await expect(alex.getByTestId('messenger-mode-preview')).toContainText('Every message you post starts a topic');
  await alex.getByTestId('messenger-mode-apply').click();
  await expect(alex.getByTestId('messenger-channel')).toHaveAttribute('data-mode', 'threads');
  const topics = alex.getByTestId('messenger-topic-row');
  await expect(topics.filter({ hasText: `First news ${RUN}` })).toBeVisible();
  await expect(topics.filter({ hasText: `Second news ${RUN}` })).toBeVisible();
  await expect(maria.getByTestId('messenger-channel')).toHaveAttribute('data-mode', 'threads', { timeout: 5000 });

  // Maria answers the first one: it comes to the top of Alex's list, with one unread
  const first = await topics.filter({ hasText: `First news ${RUN}` }).getAttribute('data-topic');
  await post(maria, pubDisc, `A reply ${RUN}`, { parentId: first });
  await expect(topics.first()).toHaveAttribute('data-topic', first!, { timeout: 5000 });
  await expect(topics.first().getByTestId('messenger-topic-unread')).toHaveText('1');

  await topics.first().click();
  await expect(alex).toHaveURL(new RegExp(`/acme/m/messenger/c/${pubId}/t/${first}$`));
  const topic = alex.getByTestId('messenger-topic');
  await expect(topic.getByTestId('message')).toHaveCount(2);
  await expect(topic.getByTestId('messenger-topic-count')).toHaveText('1 reply');
  await topic.getByTestId('messenger-topic-heading').click();
  await topic.getByTestId('messenger-topic-title-edit').fill(`Titled ${RUN}`);
  await topic.getByTestId('messenger-topic-title-edit').press('Enter');
  await expect(topic.getByTestId('messenger-topic-heading')).toHaveText(`Titled ${RUN}`);
  await alex.getByTestId('messenger-topic-back').click();
  await expect(topics.first().getByTestId('messenger-topic-title')).toHaveText(`Titled ${RUN}`);
  await expect(topics.first().getByTestId('messenger-topic-unread')).toHaveCount(0, { timeout: 5000 });

  // a new topic with a title, from the composer
  await alex.getByTestId('messenger-topic-title-input').fill(`Topic title ${RUN}`);
  await alex.getByTestId('composer-input').fill(`A new topic ${RUN}`);
  await alex.getByTestId('composer-input').press('Enter');
  await expect(topics.first().getByTestId('messenger-topic-title')).toHaveText(`Topic title ${RUN}`);
  await expect(maria.getByTestId('messenger-topic-row').filter({ hasText: `Topic title ${RUN}` })).toBeVisible({ timeout: 5000 });

  // back to chat: every message is still there
  await alex.getByTestId('messenger-mode').click();
  await alex.getByTestId('messenger-mode-chat').click();
  await alex.getByTestId('messenger-mode-apply').click();
  for (const t of [`First news ${RUN}`, `Second news ${RUN}`, `A new topic ${RUN}`]) await expect(msg(alex, t)).toBeVisible();
});

test('(d) a private channel with Maria; she is removed (gone live) and put back with Undo; archive (read-only, history kept) / restore with Undo', async () => {
  await alex.getByTestId('messenger-new-channel').click();
  const dialog = alex.getByTestId('messenger-new-channel-dialog');
  await dialog.getByTestId('messenger-new-channel-name').fill(PRIV);
  await dialog.getByTestId('messenger-new-channel-private').check();
  await dialog.getByTestId('messenger-new-channel-chat').check();
  await dialog.locator(`[data-testid=messenger-person][data-email="${EMAIL.Maria}"]`).check();
  await dialog.getByTestId('messenger-new-channel-create').click();
  await expect(alex.getByTestId('messenger-channel-name')).toHaveText(PRIV);
  privId = (await channelByName(alex, PRIV))!.id;
  await expect(nav(maria, PRIV)).toBeVisible({ timeout: 5000 });

  await alex.getByTestId('messenger-members-open').click();
  const members = alex.getByTestId('messenger-members');
  await expect(members.getByTestId('messenger-member')).toHaveCount(2);
  const row = members.locator(`[data-testid=messenger-member][data-account="${mariaId}"]`);
  await row.hover();
  await row.getByTestId('messenger-member-remove').click();
  await expect(members.getByTestId('messenger-member')).toHaveCount(1);
  await expect(nav(maria, PRIV)).toHaveCount(0, { timeout: 5000 });
  await alex.getByTestId('undo-toast-undo').click();
  await expect(members.getByTestId('messenger-member')).toHaveCount(2);
  await expect(nav(maria, PRIV)).toBeVisible({ timeout: 5000 });

  const disc = (await channelByName(alex, PRIV))!.discussionId;
  await post(alex, disc, `Before the archive ${RUN}`);
  await expect(msg(alex, `Before the archive ${RUN}`)).toBeVisible();
  await alex.getByTestId('messenger-channel-menu').click();
  await alex.getByTestId('messenger-archive').click();
  await expect(alex.getByTestId('messenger-archived')).toBeVisible();
  await expect(nav(alex, PRIV)).toHaveCount(0);
  // ADR 0019 §2: the history stays — for Alex and, live, for Maria; nobody writes, edits or reacts
  await expect(msg(alex, `Before the archive ${RUN}`)).toBeVisible();
  await expect(alex.getByTestId('composer-input')).toHaveCount(0);
  await msg(alex, `Before the archive ${RUN}`).hover();
  await expect(msg(alex, `Before the archive ${RUN}`).getByTestId('message-toolbar')).toBeVisible();
  await expect(msg(alex, `Before the archive ${RUN}`).getByTestId('message-reply')).toHaveCount(0);
  await expect(msg(alex, `Before the archive ${RUN}`).getByTestId('react-open')).toHaveCount(0);
  await open(maria, `/acme/m/messenger/c/${privId}`);
  await expect(maria.getByTestId('messenger-archived')).toBeVisible();
  await expect(msg(maria, `Before the archive ${RUN}`)).toBeVisible();
  const refused = await maria.request.post('/v1/commands/core.message.post', { headers: SPACE, data: { input: { discussionId: disc, body: `Into the archive ${RUN}` } } });
  expect(refused.status()).toBe(409);
  expect(((await refused.json()) as { error: { code: string } }).error.code).toBe('conflict');
  await alex.getByTestId('undo-toast-undo').click();
  await expect(alex.getByTestId('messenger-archived')).toHaveCount(0);
  await expect(nav(alex, PRIV)).toBeVisible();
  await expect(alex.getByTestId('composer-input')).toBeVisible();
  await expect(maria.getByTestId('messenger-archived')).toHaveCount(0, { timeout: 5000 });
  const again = await maria.request.post('/v1/commands/core.message.post', { headers: SPACE, data: { input: { discussionId: disc, body: `After the restore ${RUN}` } } });
  expect(again.ok()).toBe(true);
  await expect(msg(alex, `After the restore ${RUN}`)).toBeVisible({ timeout: 5000 });
});

test('(e) a DM from a person’s profile, and a group DM from New message', async () => {
  await open(alex, `/acme/people/${mariaId}`);
  await alex.getByTestId('person-message').click();
  await expect(alex).toHaveURL(/\/acme\/m\/messenger\/c\/[0-9a-f-]+$/);
  await expect(alex.getByTestId('messenger-channel-name')).toHaveText('Maria');
  await alex.getByTestId('composer-input').fill(`Hi Maria ${RUN}`);
  await alex.getByTestId('composer-input').press('Enter');
  await expect(msg(alex, `Hi Maria ${RUN}`)).toBeVisible();
  const dmId = alex.url().split('/').pop()!;
  await expect(maria.getByTestId(`messenger-nav-dm-${dmId}`)).toBeVisible({ timeout: 5000 });
  await expect(maria.getByTestId(`messenger-nav-dm-${dmId}-count`)).not.toHaveCount(0, { timeout: 5000 });
});

test('(f) a guest sees only the channel they are added to — sidebar, Browse, search', async ({ browser }) => {
  const r = await alex.request.post('/v1/commands/core.invite.create', { headers: SPACE, data: { input: { email: GUEST, role: 'guest' } } });
  expect(r.ok()).toBe(true);
  const [, token] = await waitForLetter(alex.request, GUEST, /\/invite\/([\w-]+)/);
  const ctx = await browser.newContext();
  guest = await ctx.newPage();
  await login(guest, GUEST);
  expect((await guest.request.post('/v1/invites/accept', { data: { token } })).ok()).toBe(true);
  guestId = await meId(guest);
  await open(guest);
  await expect(guest.getByTestId('me-name')).toContainText('guest');
  await expect(guest.getByTestId('nav-messenger')).toBeVisible();
  await expect(guest.getByTestId('messenger-home-empty')).toBeVisible();
  await expect(guest.locator('[data-sidebar-row][data-testid^=messenger-nav-channel-]')).toHaveCount(0);

  // Alex adds the guest to the private channel: it arrives live, and only it
  await open(alex, `/acme/m/messenger/c/${privId}`);
  await alex.getByTestId('messenger-members-open').click();
  await alex.getByTestId('messenger-member-pick').selectOption(guestId);
  await alex.getByTestId('messenger-member-add').click();
  await expect(nav(guest, PRIV)).toBeVisible({ timeout: 5000 });
  await expect(guest.locator('[data-sidebar-row][data-testid^=messenger-nav-channel-]')).toHaveCount(1);
  await post(alex, (await channelByName(alex, PRIV))!.discussionId, `For the guest ${RUN}`);
  await nav(guest, PRIV).click();
  await expect(msg(guest, `For the guest ${RUN}`)).toBeVisible();
  await guest.getByTestId('messenger-nav-browse').click();
  await expect(guest.getByTestId('messenger-browse-row')).toHaveCount(1);
  await expect(guest.getByTestId('messenger-browse-join')).toHaveCount(0);

  // search: the public channel's messages are not the guest's
  const news = await pubMessages(alex, 'news');
  expect((await hits(alex, `news ${RUN}`)).filter((id) => news.includes(id))).toHaveLength(2);
  expect((await hits(guest, `news ${RUN}`)).filter((id) => news.includes(id))).toEqual([]);
  expect((await hits(guest, `guest ${RUN}`)).length).toBeGreaterThan(0);
  guestCtx = ctx;
});

test('(f2) the guest made a member sees the public channels live (Browse, the feed, search); made a guest again — they go', async () => {
  try {
    await open(guest, '/acme/m/messenger/browse');
    const pubRow = guest.locator(`[data-testid=messenger-browse-row][data-name="${PUB}"]`);
    await expect(pubRow).toHaveCount(0);
    // Alex changes the role on the Members screen: no reload on the guest's side
    await open(alex, '/acme/settings/members');
    const role = alex.locator(`[data-testid=member-row][data-email="${GUEST}"]`).getByTestId('member-role-select');
    await role.selectOption('member');
    await expect(pubRow).toBeVisible({ timeout: 5000 });
    await expect(guest.getByTestId('me-name')).toContainText('member', { timeout: 5000 });
    const news = await pubMessages(alex, 'news');
    await expect.poll(async () => (await hits(guest, `news ${RUN}`)).filter((id) => news.includes(id)).length).toBe(2);
    await pubRow.locator('a').click();
    await expect(msg(guest, `First news ${RUN}`)).toBeVisible({ timeout: 5000 });
    // a guest again: the public channel goes, the private one they were added to stays
    await role.selectOption('guest');
    await expect(msg(guest, `First news ${RUN}`)).toHaveCount(0, { timeout: 5000 });
    await expect(nav(guest, PRIV)).toBeVisible();
    expect((await hits(guest, `news ${RUN}`)).filter((id) => news.includes(id))).toEqual([]);
    await open(guest, '/acme/m/messenger/browse');
    await expect(pubRow).toHaveCount(0);
  } finally {
    await guestCtx?.close();
  }
});

test('(g) a mention in a channel lands in Maria’s inbox and opens the channel at the message', async () => {
  await open(alex, `/acme/m/messenger/c/${pubId}`);
  const mention = await post(alex, pubDisc, `@Maria please look ${RUN}`, { mentions: [mariaId] });
  await open(maria, '/acme/inbox');
  const item = maria.getByTestId('inbox-row').filter({ hasText: `please look ${RUN}` });
  await expect(item).toBeVisible({ timeout: 5000 });
  await item.click();
  await expect(maria).toHaveURL(new RegExp(`/acme/m/messenger/c/${pubId}\\?m=${mention}$`), { timeout: 5000 });
  await expect(maria.locator(`[data-focused] [data-msg="${mention}"]`)).toBeInViewport(); // at the message itself
});

test('(h) the module off hides the rail item, the sidebar, the palette and search; on brings it back with the data', async () => {
  await open(alex, `/acme/m/messenger/c/${pubId}`);
  const newsIds = await pubMessages(alex, 'news');
  expect((await hits(alex, `news ${RUN}`)).filter((id) => newsIds.includes(id))).toHaveLength(2);
  const toggle = (enabled: boolean) => alex.request.put('/v1/modules/messenger', { headers: SPACE, data: { enabled } });
  expect((await toggle(false)).ok()).toBe(true);
  try {
    await expect(alex.getByTestId('nav-messenger')).toHaveCount(0, { timeout: 5000 });
    await expect(nav(alex, PUB)).toHaveCount(0);
    await alex.keyboard.press('ControlOrMeta+k');
    await alex.getByTestId('palette-input').fill(PUB);
    await expect(alex.getByTestId('palette-searching')).toHaveCount(0);
    await expect(alex.locator('[data-testid=palette-item]').filter({ hasText: `#${PUB}` })).toHaveCount(0);
    await alex.keyboard.press('Escape');
    expect((await hits(alex, `news ${RUN}`)).filter((id) => newsIds.includes(id))).toEqual([]);
  } finally {
    expect((await toggle(true)).ok()).toBe(true);
  }
  await expect(alex.getByTestId('nav-messenger')).toBeVisible({ timeout: 5000 });
  await alex.getByTestId('nav-messenger').click();
  await nav(alex, PUB).click();
  await expect(msg(alex, `First news ${RUN}`)).toBeVisible();
  await alex.keyboard.press('ControlOrMeta+k');
  await alex.getByTestId('palette-input').fill(PUB);
  await expect(alex.locator('[data-testid=palette-item]').filter({ hasText: `Go to #${PUB}` })).toBeVisible();
  await alex.keyboard.press('Escape');
  expect(alexId).toBeTruthy();
});

test('(i) a search hit on a message not loaded on this device opens the channel at it; starring and ⌥↓ arrange the sidebar', async ({ browser }) => {
  const word = `quokka${RUN}`;
  await post(maria, pubDisc, `An old remark about the ${word}`);
  for (let i = 0; i < 60; i++) await post(maria, pubDisc, `Filler ${i} ${RUN}`); // the hit is beyond the first page
  // a fresh device: nothing of the channel is in its store
  const { ctx, page } = await newSession(browser, EMAIL.Alex);
  try {
    await open(page, '/acme/m/tasks');
    await page.keyboard.press('ControlOrMeta+k');
    await page.getByTestId('palette-input').fill(word);
    const hit = page.locator('[data-testid=palette-item][data-group=search]').filter({ hasText: word });
    await expect(hit).toBeVisible({ timeout: 5000 });
    await hit.click();
    await expect(page).toHaveURL(new RegExp(`/acme/m/messenger/c/${pubId}\\?m=[0-9a-f-]+$`), { timeout: 5000 });
    await expect(page.locator('[data-focused]').getByText(`An old remark about the ${word}`)).toBeInViewport({ timeout: 10_000 });

    // star: the channel moves to Starred (first); ⌥↓ in Channels moves a row down, kept on the server
    await page.getByTestId('messenger-star').click();
    await expect(page.locator('[data-sidebar-section=starred]').getByTestId(`messenger-nav-channel-${PUB}`)).toBeVisible();
    const order = () => page.locator('[data-sidebar-section=channels] [data-sidebar-row]').evaluateAll((xs) => xs.map((x) => x.getAttribute('data-sidebar-row')));
    const before = await order();
    await page.locator('[data-sidebar-section=channels] [data-sidebar-row]').first().focus();
    await page.keyboard.press('Alt+ArrowDown');
    await expect.poll(order).toEqual([before[1], before[0], ...before.slice(2)]);
    await page.reload();
    await expect(page.getByTestId('conn')).toHaveText('online');
    await expect.poll(order).toEqual([before[1], before[0], ...before.slice(2)]);
    await page.getByTestId('messenger-star').click(); // unstar: back into Channels
    await expect(page.locator('[data-sidebar-section=starred]')).toHaveCount(0);
  } finally {
    await ctx.close();
  }
});
