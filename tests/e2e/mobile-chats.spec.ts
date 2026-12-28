/**
 * Chats on a phone (MB2, plan § MB2; prototype `mobile/MobileApp.tsx:288`, `mobile/gist.ts`) in a real browser at
 * 390×844: two tiers — **Moving** (something new for me) with a gist line built from the graph (a mention waiting on me, a
 * decision recorded since my mark, a message that reads like a task — proposed) and **Quiet** (read; the last message) — the
 * same text after a reload, and not one request to the AI; a row opens the conversation on the stack; a thread opens over a
 * chat channel, a topic of a threads channel opens on the stack over the channel; Back returns.
 *
 * The phone's size is set per test (`setViewportSize`): every other spec runs at the default desktop size, untouched.
 */
import { expect, test, type Page } from '@playwright/test';
import { EMAIL, newSession } from './auth.ts';

test.describe.configure({ mode: 'serial' });

const PHONE = { width: 390, height: 844 };
const RUN = Math.random().toString(36).slice(2, 7);
let alex: Page, maria: Page;
let alexId = '', mariaId = '';
let busy = { id: '', discussionId: '' }; // chat mode: Maria mentions Alex, records a decision, asks for a review
let calm = { id: '', discussionId: '' }; // chat mode: only Alex wrote
let topics = { id: '', discussionId: '' }; // threads mode: Maria starts a topic
let threadRoot = '';

const chat = (p: Page, name: string) => p.locator(`[data-testid=mobile-chat][data-channel="${name}"]`);

async function phone(p: Page, path: string) {
  await p.setViewportSize(PHONE);
  await p.waitForTimeout(300);
  await p.evaluate(() => window.__koles?.store.setLocal('workspace', undefined));
  await p.goto(path);
  await expect(p.getByTestId('mobile-shell')).toBeVisible();
  await expect.poll(() => p.evaluate(() => window.__koles?.store.conn)).toBe('online');
}

const idOf = async (p: Page) => ((await (await p.request.get('/v1/me', { headers: { 'x-koles-space': 'acme' } })).json()) as { account: { id: string } }).account.id;

async function createChannel(p: Page, input: Record<string, unknown>) {
  return p.evaluate(async (i) => {
    const id = crypto.randomUUID();
    const discussionId = crypto.randomUUID();
    await window.__koles!.store.runBatch([{ command: 'messenger.channel.create', input: { id, discussionId, ...i } }]);
    return { id, discussionId };
  }, input);
}

async function run(p: Page, command: string, input: Record<string, unknown>) {
  await p.evaluate(async ({ c, i }) => void (await window.__koles!.store.runBatch([{ command: c, input: i }])), { c: command, i: input });
}

async function post(p: Page, discussionId: string, body: string, extra: Record<string, unknown> = {}) {
  const id = crypto.randomUUID();
  await run(p, 'core.message.post', { id, discussionId, body, ...extra });
  return id;
}

test.beforeAll(async ({ browser }) => {
  ({ page: alex } = await newSession(browser, EMAIL.Alex));
  ({ page: maria } = await newSession(browser, EMAIL.Maria));
  for (const p of [alex, maria]) await expect.poll(() => p.evaluate(() => window.__koles?.store.conn)).toBe('online');
  alexId = await idOf(alex);
  mariaId = await idOf(maria);
  busy = await createChannel(alex, { name: `mb2-busy-${RUN}`, mode: 'chat', isPrivate: true, memberIds: [mariaId] });
  calm = await createChannel(alex, { name: `mb2-calm-${RUN}`, mode: 'chat', isPrivate: true, memberIds: [mariaId] });
  topics = await createChannel(alex, { name: `mb2-topics-${RUN}`, mode: 'threads', isPrivate: true, memberIds: [mariaId] });
  await post(alex, calm.discussionId, `Notes are in the drive ${RUN}`);
  await expect.poll(() => maria.evaluate((id) => !!window.__koles!.store.visible().get(id), busy.id)).toBe(true);
  await post(maria, busy.discussionId, `@Alex the phone build is up ${RUN}`, { mentions: [alexId] });
  const source = await post(maria, busy.discussionId, `Decided: we ship the phone app on Friday ${RUN}`);
  await run(maria, 'messenger.decision.record', { id: crypto.randomUUID(), text: `We ship the phone app on Friday ${RUN}`, sourceMessageId: source });
  await post(maria, busy.discussionId, `Can you review the onboarding copy ${RUN}`);
  threadRoot = await post(maria, busy.discussionId, `Thread starter ${RUN}`);
  await post(maria, topics.discussionId, `A topic for the phone ${RUN}`);
});

test('Moving and Quiet: the gist says what is new, from the graph — the same after a reload, no AI asked', async () => {
  const asked: string[] = [];
  alex.on('request', (r) => r.url().includes('/v1/ai/') && asked.push(r.url()));
  await phone(alex, '/acme/m/messenger');
  await expect(alex.getByTestId('mobile-chats')).toBeVisible();
  const b = chat(alex, `mb2-busy-${RUN}`);
  await expect(b).toHaveAttribute('data-tier', 'moving');
  const gist = b.getByTestId('mobile-chat-gist');
  await expect(gist).toContainText('Maria mentioned you', { timeout: 5000 });
  await expect(gist).toContainText(`decided We ship the phone app on Friday ${RUN}`);
  await expect(gist).toContainText('proposed');
  await expect(b.getByTestId('mobile-chat-unread')).toHaveText('4');
  await expect(b.locator('[data-marker=mention]')).toBeVisible();

  const c = chat(alex, `mb2-calm-${RUN}`);
  await expect(c).toHaveAttribute('data-tier', 'quiet');
  await expect(c.getByTestId('mobile-chat-gist')).toHaveText(`You: Notes are in the drive ${RUN}`);
  await expect(chat(alex, `mb2-topics-${RUN}`).getByTestId('mobile-chat-gist')).toHaveText('1 new topic');
  // the Moving tier comes first
  const tiers = await alex.getByTestId('mobile-chat').evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.tier));
  expect(tiers.indexOf('quiet')).toBeGreaterThan(tiers.lastIndexOf('moving'));

  const before = await gist.textContent();
  await alex.reload();
  await expect(alex.getByTestId('mobile-chats')).toBeVisible();
  await expect(chat(alex, `mb2-busy-${RUN}`).getByTestId('mobile-chat-gist')).toHaveText(before!);
  expect(asked).toEqual([]);
});

test('a row opens the conversation on the stack; a thread opens over a chat channel; Back returns', async () => {
  await phone(alex, '/acme/m/messenger');
  await chat(alex, `mb2-busy-${RUN}`).click();
  const screen = alex.getByTestId('mobile-screen');
  await expect(screen).toHaveAttribute('data-address', `/m/messenger/c/${busy.id}`);
  await expect(alex.getByTestId('mobile-screen-title')).toHaveText(`#mb2-busy-${RUN}`);
  const msg = alex.locator(`[data-msg="${threadRoot}"]`);
  await msg.hover();
  await msg.getByTestId('message-reply').click();
  const thread = alex.getByTestId('messenger-thread');
  await expect(thread).toBeVisible();
  const box = (await thread.boundingBox())!;
  expect(box.width).toBeGreaterThanOrEqual(PHONE.width - 2); // over the channel, not beside it
  expect(await alex.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(PHONE.width);
  await alex.getByTestId('mobile-back').click();
  await expect(screen).toHaveCount(0);
  await expect(alex.getByTestId('mobile-chats')).toBeVisible();
});

test('a topic of a threads channel opens on the stack over the channel; Back — to the channel, then to the list', async () => {
  await phone(alex, '/acme/m/messenger');
  await chat(alex, `mb2-topics-${RUN}`).click();
  await expect(alex.getByTestId('mobile-screen')).toHaveAttribute('data-address', `/m/messenger/c/${topics.id}`);
  await alex.getByTestId('messenger-topic-row').filter({ hasText: `A topic for the phone ${RUN}` }).click();
  await expect(alex.getByTestId('mobile-screen')).toHaveAttribute('data-address', new RegExp(`^/m/messenger/c/${topics.id}/t/`));
  await expect(alex.getByTestId('mobile-shell')).toHaveAttribute('data-depth', '2');
  await alex.getByTestId('mobile-back').click();
  await expect(alex.getByTestId('mobile-screen')).toHaveAttribute('data-address', `/m/messenger/c/${topics.id}`);
  await alex.getByTestId('mobile-back').click();
  await expect(alex.getByTestId('mobile-screen')).toHaveCount(0);
});
