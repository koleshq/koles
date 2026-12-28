/**
 * messenger M3 against a real Postgres (plan § M3; ADR 0018 §3–4, ADR 0011, D52): the “needs you” rules (a question in a
 * 1:1 DM, a member named in a question, a reply in a thread — `domain/needs-you.ts`, port of the prototype's `needsYou`)
 * and their producers (`subscribers.ts`: items through `ctx.notify`, once per message and person, only to who sees the
 * message, never for `@ai`, AI answers or the seed; a name by the space's directory, ADR 0020 §2); the answer that closes
 * an item on the server (`ctx.inbox.resolve`, ADR 0020 §1 — a reply through the bare API counts, no client involved);
 * `@ai` in a channel — one answer, the caller's message with `source: 'ai'`, in the intersection of the channel members'
 * rights: a member without project P gets nothing of P.
 *
 * Boots the messenger with tasks: project P is the tasks module's — reached through the graph, never imported.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrap, DEV, FakeProvider, KolesError, postAnswer, type DomainEvent, type Source } from '@koles/core';
import messenger from '../src/server.ts';
import { seedMessenger } from '../src/seed.ts';
import { addressedByName, answers, asksAi, dmQuestionTo, isQuestion, namedQuestionTo, QUESTION_KIND, threadRecipients, THREAD_KIND, type MessageFacts } from '../src/domain/needs-you.ts';
import { boot, KNOWN, until } from '../../../core/kernel/test/harness.ts';

type Sys = Awaited<ReturnType<typeof boot>>;
let sys: Sys;
type Who = { tenantId: string; actorId: string; source: Source };
const A: Who = { tenantId: DEV.acme, actorId: DEV.alex, source: 'ui' };
const M: Who = { tenantId: DEV.acme, actorId: DEV.maria, source: 'ui' };
const B: Who = { tenantId: DEV.acme, actorId: DEV.bob, source: 'ui' }; // Bob, a member of Acme here
const API = (who: Who): Who => ({ ...who, source: 'api' }); // a message through the bare API: no client of anyone's runs
const fake = new FakeProvider();

// oxlint-disable-next-line typescript/no-explicit-any -- command results are loosely typed on purpose here
const run = async (who: Who, command: string, input: unknown): Promise<any> => (await sys.k.execute({ ...who, command, input })).result;
const fails = async (who: Who, command: string, input: unknown) => {
  try {
    await run(who, command, input);
  } catch (e) {
    if (e instanceof KolesError) return e.code;
    throw e;
  }
  throw new Error(`${command} unexpectedly succeeded`);
};
const post = async (who: Who, discussionId: string, body: string, extra: Record<string, unknown> = {}) => (await run(who, 'core.message.post', { id: randomUUID(), discussionId, body, ...extra })).id as string;
interface Item {
  id: string;
  recipient_id: string;
  kind: string;
  section: string;
  subject_id: string;
  state: string;
  count: number;
}
const items = async (where: string, args: unknown[]) => (await sys.admin.query(`select id, recipient_id, kind, section, subject_id, state, count from core.inbox_item where tenant_id = $1 and ${where}`, [DEV.acme, ...args])).rows as Item[];
const itemsAbout = (subject: string) => items(`subject_id = $2`, [subject]);
/** The event queue is async: wait until `n` items exist about `subject` (and stay for a beat, so a late duplicate shows). */
const settled = async (subject: string, n: number) => {
  if (n) await until(async () => (await itemsAbout(subject)).length >= n);
  await new Promise((r) => setTimeout(r, 250));
  return itemsAbout(subject);
};
const channel = async (who: Who, input: Record<string, unknown>) => (await run(who, 'messenger.channel.create', input)) as { id: string; discussionId: string };

let dm = { id: '', discussionId: '' };
let team = { id: '', discussionId: '' }; // #team (chat): Alex, Maria, Bob
let topics = { id: '', discussionId: '' }; // #topics (threads): Alex, Maria, Bob

beforeAll(async () => {
  sys = await boot('koles_test_messenger_needs', [messenger, (await KNOWN.tasks!()).default]);
  await sys.admin.query(`insert into core.membership (tenant_id, account_id, role) values ($1, $2, 'member') on conflict do nothing`, [DEV.acme, DEV.bob]);
  dm = (await run(A, 'messenger.dm.open', { memberIds: [DEV.maria] })) as typeof dm;
  team = await channel(A, { name: `team-${randomUUID().slice(0, 6)}`, mode: 'chat', isPrivate: true, memberIds: [DEV.maria, DEV.bob] });
  topics = await channel(A, { name: `topics-${randomUUID().slice(0, 6)}`, mode: 'threads', memberIds: [DEV.maria, DEV.bob] });
});
afterAll(() => sys?.close());

/* ======================================================================== the rules (pure) */

const msg = (body: string, extra: Partial<MessageFacts> = {}): MessageFacts => ({ id: 'm', authorId: 'alex', body, source: 'ui', parentId: null, mentions: [], ...extra });
const at = (m: number) => `2026-09-29T10:0${m}:00.000Z`;

describe('the rules of “needs you” (domain/needs-you.ts)', () => {
  const people = [
    { id: 'alex', name: 'Alex' },
    { id: 'maria', name: 'Maria Lopez' },
    { id: 'bob', name: 'Bob' },
  ];

  it('a question: “?” or a request; a quote is someone else’s words', () => {
    expect(isQuestion('Can we ship Friday?')).toBe(true);
    expect(isQuestion('Please review the pricing page')).toBe(true);
    expect(isQuestion('Можешь посмотреть макет')).toBe(true);
    expect(isQuestion('Shipped the fix.')).toBe(false);
    expect(isQuestion('> is it done?\nDone.')).toBe(false);
  });

  it('named the way one addresses someone — not a name in passing, not an @mention', () => {
    expect(addressedByName('Maria, can you check it?', people)).toEqual(['maria']);
    expect(addressedByName('Ready. Bob can you merge?', people)).toEqual(['bob']);
    expect(addressedByName('What do you think, Maria?', people)).toEqual(['maria']);
    expect(addressedByName('Thanks Maria for the notes', people)).toEqual([]);
    expect(addressedByName('@Maria, can you check it?', people)).toEqual([]);
    expect(addressedByName('Mariana, can you?', people)).toEqual([]);
  });

  it('a 1:1 DM question goes to the other person; a group DM or a statement does not; @ai never asks people', () => {
    const one = { kind: 'dm' as const, memberIds: ['alex', 'maria'] };
    expect(dmQuestionTo(msg('Got a minute for the pricing copy?'), one)).toBe('maria');
    expect(dmQuestionTo(msg('Sure, 2pm works.'), one)).toBeNull();
    expect(dmQuestionTo(msg('@ai what did we decide?'), one)).toBeNull();
    expect(asksAi('hey @AI: what is new?')).toBe(true);
    expect(dmQuestionTo(msg('Any news?', { mentions: ['maria'] }), one)).toBeNull(); // the mention is the core's item
    expect(dmQuestionTo(msg('Any news?', { source: 'system' }), one)).toBeNull(); // the seed
    expect(dmQuestionTo(msg('Any news?', { source: 'ai' }), one)).toBeNull();
    expect(dmQuestionTo(msg('Any news?'), { kind: 'dm', memberIds: ['alex', 'maria', 'bob'] })).toBeNull();
  });

  it('by name: members only, never the author, never the other one of a 1:1 DM', () => {
    const chan = { kind: 'channel' as const, memberIds: ['alex', 'maria'] };
    expect(namedQuestionTo(msg('Maria, can you check it? Bob, you too?'), chan, people)).toEqual(['maria']);
    expect(namedQuestionTo(msg('Maria, the deploy is done.'), chan, people)).toEqual([]);
    expect(namedQuestionTo(msg('Alex, can I?', { authorId: 'alex' }), chan, people)).toEqual([]);
    expect(namedQuestionTo(msg('Maria, can you?'), { kind: 'dm', memberIds: ['alex', 'maria'] }, people)).toEqual([]);
  });

  it('a thread reply: its first author and those who wrote, minus the one replying, the mentioned and the asked', () => {
    const reply = msg('Looks good', { authorId: 'bob', parentId: 'root', mentions: ['carol'] });
    expect(threadRecipients(reply, { authorId: 'alex' }, ['maria', 'bob', 'carol', 'maria'], []).toSorted()).toEqual(['alex', 'maria']);
    expect(threadRecipients(reply, { authorId: 'alex' }, ['maria'], ['maria'])).toEqual(['alex']);
    expect(threadRecipients(msg('top level'), { authorId: 'alex' }, [], [])).toEqual([]);
    expect(threadRecipients(msg('@ai sum it up', { parentId: 'root' }), { authorId: 'bob' }, [], [])).toEqual([]);
  });

  it('my later answer in the same place closes my item; elsewhere, earlier or an AI answer does not', () => {
    const q = { id: 'q', discussionId: 'd', parentId: null, createdAt: at(1) };
    const me = (x: Partial<{ id: string; discussionId: string; parentId: string | null; createdAt: string; source: string }>) => ({ id: 'r', discussionId: 'd', parentId: null, authorId: 'maria', createdAt: at(2), ...x });
    const question = { kind: QUESTION_KIND, recipientId: 'maria' };
    expect(answers(question, q, me({}), 'chat')).toBe(true); // top level of a chat
    expect(answers(question, q, me({ parentId: 'other' }), 'chat')).toBe(false); // another thread
    expect(answers(question, q, me({ createdAt: at(0) }), 'chat')).toBe(false); // before it
    expect(answers(question, q, me({ discussionId: 'x' }), 'chat')).toBe(false);
    expect(answers(question, q, me({ source: 'ai' }), 'chat')).toBe(false);
    expect(answers({ ...question, recipientId: 'bob' }, q, me({}), 'chat')).toBe(false); // not mine
    expect(answers(question, q, me({ parentId: 'other' }), 'dm')).toBe(true); // a DM: anything later
    expect(answers(question, q, me({}), 'threads')).toBe(false); // a new topic is not an answer
    expect(answers(question, q, me({ parentId: 'q' }), 'threads')).toBe(true); // a reply in its topic
    expect(answers({ kind: THREAD_KIND, recipientId: 'maria' }, q, me({ parentId: 'q' }), 'threads')).toBe(true);
    expect(answers({ kind: THREAD_KIND, recipientId: 'maria' }, q, me({ parentId: 'z' }), 'chat')).toBe(false);
  });
});

/* ======================================================================== the producers */

describe('the producers: items through ctx.notify, once, only to who sees the message', () => {
  it('a question in a DM → the other person, under Questions; a statement → nothing; the author gets nothing', async () => {
    const q = await post(A, dm.discussionId, 'Hey, got a minute for the pricing copy?');
    const got = await settled(q, 1);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ recipient_id: DEV.maria, kind: QUESTION_KIND, section: 'questions', state: 'open', count: 1 });
    const inbox = (await bootstrap(sys.k, DEV.acme, DEV.maria)).entities.find((e) => e.id === got[0]!.id);
    expect(inbox?.data).toMatchObject({ group: 'messenger', title: 'asked you', actorId: DEV.alex, subjectId: q });
    expect((await bootstrap(sys.k, DEV.acme, DEV.alex)).entities.some((e) => e.id === got[0]!.id)).toBe(false);
    const s = await post(A, dm.discussionId, 'The enterprise tier reads a bit stiff.');
    expect(await settled(s, 0)).toHaveLength(0);
  });

  it('an @mention is the core’s item only; @ai asks nobody; an AI answer tells nobody', async () => {
    const m = await post(A, dm.discussionId, '@Maria can you look?', { mentions: [DEV.maria] });
    expect((await settled(m, 1)).map((i) => i.kind)).toEqual(['core.mention']);
    const ai = await post(A, dm.discussionId, '@ai what did we decide about pricing?');
    expect(await settled(ai, 0)).toHaveLength(0);
    const answer = await postAnswer(sys.k, fake, { tenantId: DEV.acme, actorId: DEV.alex, discussionId: dm.discussionId, messageId: ai });
    expect(await settled(answer.posted.messageId, 0)).toHaveLength(0);
  });

  it('an edit that makes a message a question asks then — and a second edit does not ask again', async () => {
    const m = await post(A, dm.discussionId, 'Pricing copy is in the doc.');
    expect(await settled(m, 0)).toHaveLength(0);
    await run(A, 'core.message.edit', { id: m, body: 'Pricing copy is in the doc — can you check it?' });
    expect(await settled(m, 1)).toHaveLength(1);
    await run(A, 'core.message.edit', { id: m, body: 'Pricing copy is in the doc — can you check it today?' });
    const after = await settled(m, 1);
    expect(after).toHaveLength(1);
    expect(after[0]!.count).toBe(1);
  });

  it('a second delivery of the same event is a replay: still one item', async () => {
    const q = await post(A, dm.discussionId, 'Is the invoice out?');
    await settled(q, 1);
    const event: DomainEvent = { id: randomUUID(), name: 'core.message.posted', tenantId: DEV.acme, actorId: DEV.alex, at: new Date().toISOString(), payload: { messageId: q, discussionId: dm.discussionId, ownerModule: 'messenger', authorId: DEV.alex, parentId: null, mentions: [], createdAt: new Date().toISOString() } };
    await sys.k.consume('messenger', event);
    await sys.k.consume('messenger', event);
    const got = await itemsAbout(q);
    expect(got).toHaveLength(1);
    expect(got[0]!.count).toBe(1);
  });

  it('a reply in a thread → its first author (“your thread”) and those in it; one open item per thread that counts up', async () => {
    const root = await post(A, topics.discussionId, 'Release notes for 2.4 — draft is up');
    await post(M, topics.discussionId, 'Reads well.', { parentId: root });
    const first = await settled(root, 1);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ recipient_id: DEV.alex, kind: THREAD_KIND, section: 'threads', count: 1 });
    await post(B, topics.discussionId, 'Typo in the second line.', { parentId: root });
    await until(async () => (await itemsAbout(root)).some((i) => i.recipient_id === DEV.maria));
    const got = await settled(root, 2);
    expect(got.find((i) => i.recipient_id === DEV.alex)?.count).toBe(2);
    expect(got.find((i) => i.recipient_id === DEV.maria)).toMatchObject({ kind: THREAD_KIND, count: 1 });
    expect(got.some((i) => i.recipient_id === DEV.bob)).toBe(false);
    const titles = (await bootstrap(sys.k, DEV.acme, DEV.maria)).entities.filter((e) => e.type === 'core.inbox_item' && e.data.subjectId === root).map((e) => e.data.title);
    expect(titles).toEqual(['replied in a thread you’re in']);
    // handled, then a new reply: a new item (the old one stays done)
    const alexItem = got.find((i) => i.recipient_id === DEV.alex)!;
    await run(A, 'core.inbox.done', { id: alexItem.id });
    await post(M, topics.discussionId, 'Fixed the typo.', { parentId: root });
    await until(async () => (await itemsAbout(root)).filter((i) => i.recipient_id === DEV.alex).length === 2);
  });

  it('by name through the API: “Maria, can you …?” asks Maria — the server knows the names (ADR 0020 §2); once', async () => {
    const m = await post(API(A), team.discussionId, 'Maria, can you review the launch checklist?');
    const got = await settled(m, 1);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ recipient_id: DEV.maria, kind: QUESTION_KIND, section: 'questions', count: 1 });
    const inbox = (await bootstrap(sys.k, DEV.acme, DEV.maria)).entities.find((e) => e.id === got[0]!.id);
    expect(inbox?.data).toMatchObject({ title: 'asked you · no @mention', actorId: DEV.alex });
    // an edit does not ask again
    await run(A, 'core.message.edit', { id: m, body: 'Maria, can you review the launch checklist today?' });
    expect(await settled(m, 1)).toHaveLength(1);
    // two names, one of them @mentioned (the core's item): the other is asked by name
    const two = await post(API(A), team.discussionId, 'Bob, can you merge it? @Maria too', { mentions: [DEV.maria] });
    const both = await settled(two, 2);
    expect(both.map((i) => `${i.recipient_id === DEV.bob ? 'bob' : 'maria'}:${i.kind}`).toSorted()).toEqual(['bob:messenger.question', 'maria:core.mention']);
  });

  it('by name: a statement, a name in passing and the author’s own name ask nobody; the command is the subscriber’s only', async () => {
    const s = await post(A, team.discussionId, 'Maria, the checklist is done.');
    const p = await post(A, team.discussionId, 'Thanks Maria for the notes, can we ship?');
    const self = await post(A, team.discussionId, 'Alex, can I ship it?');
    expect(await settled(s, 0)).toHaveLength(0);
    expect(await itemsAbout(p)).toHaveLength(0);
    expect(await itemsAbout(self)).toHaveLength(0);
    expect(await fails(A, 'messenger.needs.track', { kind: 'posted', messageId: s, discussionId: team.discussionId })).toBe('forbidden');
    expect(await fails(A, 'messenger.needs.addressed', { messageId: s, people: [{ accountId: DEV.maria, name: 'Maria' }] })).toBe('unknown_command'); // the client's command is gone
  });

  it('only to who sees the message: a name outside a private channel asks nobody', async () => {
    const secret = await channel(A, { name: `secret-${randomUUID().slice(0, 6)}`, mode: 'chat', isPrivate: true });
    const m = await post(API(A), secret.discussionId, 'Maria, can you check this?');
    expect(await settled(m, 0)).toHaveLength(0);
  });

  it('a deleted message takes its item away (the core hides it); restored, it is back', async () => {
    const q = await post(A, dm.discussionId, 'Did the contract arrive?');
    const [it1] = await settled(q, 1);
    const sees = async () => (await bootstrap(sys.k, DEV.acme, DEV.maria)).entities.some((e) => e.id === it1!.id);
    expect(await sees()).toBe(true);
    await run(A, 'core.message.delete', { id: q });
    expect(await sees()).toBe(false);
    await run(A, 'core.message.restore', { id: q });
    expect(await sees()).toBe(true);
  });

  it('the dev seed asks nobody (its messages are the system’s)', async () => {
    const before = Number((await sys.admin.query(`select count(*) from core.inbox_item where tenant_id = $1`, [DEV.acme])).rows[0].count);
    await seedMessenger(sys.k);
    await new Promise((r) => setTimeout(r, 1500));
    const after = Number((await sys.admin.query(`select count(*) from core.inbox_item where tenant_id = $1`, [DEV.acme])).rows[0].count);
    expect(after).toBe(before);
  });
});

/* ======================================================================== answered: closed on the server */

/** The item of `who` about `subject`, as the recipient's bootstrap has it. */
const inboxItem = async (who: string, subject: string) => (await bootstrap(sys.k, DEV.acme, who)).entities.find((e) => e.type === 'core.inbox_item' && e.data.subjectId === subject);
const stateOf = async (itemId: string) => (await sys.admin.query(`select state, resolved_by from core.inbox_item where id = $1`, [itemId])).rows[0] as { state: string; resolved_by: string | null };
const closed = (itemId: string) => until(async () => (await stateOf(itemId)).state === 'done');

describe('my answer closes my item on the server (ADR 0020 §1) — whichever way it was sent', () => {
  it('a DM question: Maria answers through the bare API → her item is done, marked resolved by the messenger', async () => {
    const q = await post(A, dm.discussionId, 'Can you send the Q3 numbers?');
    const [item] = await settled(q, 1);
    expect(item).toMatchObject({ recipient_id: DEV.maria, state: 'open' });
    await post(API(M), dm.discussionId, 'Sent them over.');
    await closed(item!.id);
    expect(await stateOf(item!.id)).toEqual({ state: 'done', resolved_by: 'messenger' });
    expect((await inboxItem(DEV.maria, q))?.data).toMatchObject({ state: 'done', resolvedBy: 'messenger' });
  });

  it('only the recipient’s own answer, after the question: the asker writing again closes nothing', async () => {
    const q = await post(A, dm.discussionId, 'Is the invoice for ACME out?');
    const [item] = await settled(q, 1);
    await post(API(A), dm.discussionId, 'Ping — any news?');
    await new Promise((r) => setTimeout(r, 400));
    expect((await stateOf(item!.id)).state).toBe('open');
  });

  it('a thread item: a reply in that thread closes it; a message elsewhere in the channel does not', async () => {
    const root = await post(A, topics.discussionId, `Retro notes ${randomUUID().slice(0, 4)}`);
    await post(M, topics.discussionId, 'Added mine.', { parentId: root });
    const [item] = await settled(root, 1); // Alex's “replied to your thread”
    expect(item).toMatchObject({ recipient_id: DEV.alex, kind: THREAD_KIND });
    await post(API(A), topics.discussionId, 'A new topic, not an answer'); // another topic
    await new Promise((r) => setTimeout(r, 400));
    expect((await stateOf(item!.id)).state).toBe('open');
    await post(API(A), topics.discussionId, 'Thanks, merged.', { parentId: root });
    await closed(item!.id);
  });

  it('a question by name in a chat: my top-level reply closes it, a reply in another thread does not', async () => {
    const q = await post(A, team.discussionId, 'Bob, can you check the staging deploy?');
    const [item] = await settled(q, 1);
    expect(item).toMatchObject({ recipient_id: DEV.bob, kind: QUESTION_KIND });
    const other = await post(A, team.discussionId, 'Unrelated thread');
    await post(API(B), team.discussionId, 'on it later', { parentId: other });
    await new Promise((r) => setTimeout(r, 400));
    expect((await stateOf(item!.id)).state).toBe('open');
    await post(API(B), team.discussionId, 'Staging looks fine.');
    await closed(item!.id);
  });

  it('the core’s mention in the channel closes too (the recipient’s own); an AI answer posted for me closes nothing', async () => {
    const c = await channel(A, { name: `notes-${randomUUID().slice(0, 6)}`, mode: 'chat', isPrivate: true, memberIds: [DEV.maria] });
    const ask = await post(M, c.discussionId, '@ai what changed in the release notes?'); // before the mention
    const m = await post(A, c.discussionId, '@Maria the release notes need a look', { mentions: [DEV.maria] });
    const [mention] = await settled(m, 1);
    expect(mention).toMatchObject({ kind: 'core.mention', recipient_id: DEV.maria });
    // the AI's answer is posted as Maria's message after the mention (`source: 'ai'`): not her answer
    const answer = await postAnswer(sys.k, fake, { tenantId: DEV.acme, actorId: DEV.maria, discussionId: c.discussionId, messageId: ask });
    expect(answer.posted.messageId).toBeTruthy();
    await new Promise((r) => setTimeout(r, 400));
    expect((await stateOf(mention!.id)).state).toBe('open');
    // her own words do
    await post(API(M), c.discussionId, 'Looked — fine by me.');
    await closed(mention!.id);
    expect(await stateOf(mention!.id)).toEqual({ state: 'done', resolved_by: 'messenger' });
  });

  it('the recipient can bring a resolved item back themselves', async () => {
    const q = await post(A, dm.discussionId, 'Can you approve the PO?');
    const [item] = await settled(q, 1);
    await post(API(M), dm.discussionId, 'Approved.');
    await closed(item!.id);
    await run(M, 'core.inbox.restore', { id: item!.id });
    expect(await stateOf(item!.id)).toEqual({ state: 'open', resolved_by: null });
  });
});

/* ======================================================================== @ai in a channel */

describe('@ai in a channel: one answer in the shared access of its members (ADR 0011, D52)', () => {
  it('Maria without project P: an @ai answer in their channel cites nothing of P; Alex alone gets P', async () => {
    const p = (await run(A, 'tasks.project.create', { name: 'Project P', isPrivate: true })).id as string;
    const tasks: string[] = [];
    for (const title of ['Quasar pricing sheet', 'Quasar investor call']) tasks.push((await run(A, 'tasks.task.create', { title, projectId: p })).id as string);
    await post(M, team.discussionId, 'The quasar launch moved to Friday.');
    const q = await post(A, team.discussionId, '@ai what about quasar pricing and the investor call?');
    const r = await postAnswer(sys.k, fake, { tenantId: DEV.acme, actorId: DEV.alex, discussionId: team.discussionId, messageId: q });
    expect(r.shared).toBe(true);
    expect(r.viewers).toBe(3);
    const cited = r.citations.flatMap((c) => [c.entityId, c.messageId]);
    for (const t of tasks) expect(cited).not.toContain(t);
    expect(cited).not.toContain(p);
    expect(r.answer).not.toMatch(/pricing sheet|investor call/i);
    // once: a repeat returns it; one AI message in the channel
    expect((await postAnswer(sys.k, fake, { tenantId: DEV.acme, actorId: DEV.alex, discussionId: team.discussionId, messageId: q })).replayed).toBe(true);
    const ai = (await sys.admin.query(`select author_id from core.message where discussion_id = $1 and source = 'ai'`, [team.discussionId])).rows;
    expect(ai).toEqual([{ author_id: DEV.alex }]);
    // in a channel of his own the same question finds P
    const mine = await channel(A, { name: `mine-${randomUUID().slice(0, 6)}`, mode: 'chat', isPrivate: true });
    const own = await postAnswer(sys.k, fake, { tenantId: DEV.acme, actorId: DEV.alex, discussionId: mine.discussionId, messageId: await post(A, mine.discussionId, '@ai what about the quasar pricing sheet?') });
    expect(own.citations.map((c) => c.entityId).some((id) => tasks.includes(id))).toBe(true);
  });

  it('an archived (read-only) channel takes no @ai answer', async () => {
    const c = await channel(A, { name: `old-${randomUUID().slice(0, 6)}`, mode: 'chat', memberIds: [DEV.maria] });
    const q = await post(A, c.discussionId, '@ai anything new?');
    await run(A, 'messenger.channel.archive', { id: c.id });
    await expect(postAnswer(sys.k, fake, { tenantId: DEV.acme, actorId: DEV.alex, discussionId: c.discussionId, messageId: q })).rejects.toMatchObject({ code: 'conflict' });
  });
});
