/**
 * messenger M1 against a real Postgres (plan § M1): channels public / private, DMs 1:1 and group, join / leave, members,
 * archive / restore — each with an undo that brings the graph back; the channel's audience is its discussion's (ADR 0018 §2);
 * a guest sees only the channels they are in (D41); read state counts what arrives (the `core.message.posted` subscriber)
 * and a read clears it; a mention in a channel lands in the inbox and opens the channel's discussion (K4); the module off
 * hides channels, messages and titles from bootstrap, pages and search, and on brings them back (module-contract rule 6);
 * a personal space does not get the messenger, a team space does (D37).
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AUDIENCE_MEMBERS, bootstrap, buildContext, changes, DEV, entityById, KolesError, page, search, type Change, type Source } from '@koles/core';
import messenger from '../src/server.ts';
import { seedMessenger } from '../src/seed.ts';
import { CHANNEL, READ_STATE, SIDEBAR_PREF, TOPIC, type ChannelData, type ReadStateData } from '../src/shared.ts';
import { boot, until } from '../../../core/kernel/test/harness.ts';

type Sys = Awaited<ReturnType<typeof boot>>;
let sys: Sys;
type Who = { tenantId: string; actorId: string; source: Source };
const A: Who = { tenantId: DEV.acme, actorId: DEV.alex, source: 'ui' };
const M: Who = { tenantId: DEV.acme, actorId: DEV.maria, source: 'ui' };
const G: Who = { tenantId: DEV.acme, actorId: DEV.bob, source: 'ui' }; // Bob, a guest in Acme here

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

const seen = async (who: string) => (await bootstrap(sys.k, DEV.acme, who)).entities;
const sees = async (who: string, id: string) => (await seen(who)).some((e) => e.id === id);
const channelOf = async (id: string) => (await sys.admin.query(`select audience, data, deleted_at, state from core.entity where id = $1`, [id])).rows[0] as { audience: string[] | null; data: ChannelData; deleted_at: string | null; state: string };
const audienceOf = async (id: string) => (await sys.admin.query(`select audience from core.entity where id = $1`, [id])).rows[0]?.audience as string[] | null;
const readOf = async (who: string, channelId: string) =>
  (await sys.admin.query(`select data from core.entity where type = $1 and data->>'channelId' = $2 and data->>'accountId' = $3 and deleted_at is null`, [READ_STATE, channelId, who])).rows[0]?.data as ReadStateData | undefined;
const post = async (who: Who, discussionId: string, body: string, extra: Record<string, unknown> = {}) => (await run(who, 'core.message.post', { id: randomUUID(), discussionId, body, ...extra })).id as string;
const sorted = (xs: string[]) => [...xs].toSorted();
const head = async () => Number((await sys.admin.query(`select seq from core.tenant_sync where tenant_id = $1`, [DEV.acme])).rows[0].seq);
/** The stream since `since` as one reader gets it. */
const stream = async (who: string, since: number) => {
  const out: Change[] = [];
  for (let cur = since; ; ) {
    const r = await changes(sys.k, DEV.acme, who, cur);
    out.push(...r.changes);
    cur = r.cursor;
    if (!r.more) return out;
  }
};
const upserts = (cs: Change[]) => cs.flatMap((c) => (c.op === 'upsert' ? [c.entity.id] : []));
const deletes = (cs: Change[]) => cs.flatMap((c) => (c.op === 'delete' ? [c.id] : []));
const acl = (cs: Change[]) => cs.flatMap((c) => (c.op === 'acl' ? [`${c.change}:${c.rootId}`] : []));

interface Snap {
  title: string;
  state: string;
  audience: string[] | null;
  data: Record<string, unknown>;
  deleted: boolean;
}
/** The messenger's part of the graph: its entities and the discussions it set up. */
async function graph(): Promise<Map<string, Snap>> {
  const rows = (
    await sys.admin.query(
      `select id, title, state, audience, data, deleted_at from core.entity where tenant_id = $1 and (module = 'messenger' or (type = 'core.discussion' and data->>'ownerModule' = 'messenger'))`,
      [DEV.acme],
    )
  ).rows;
  return new Map(rows.map((r) => [r.id as string, { title: r.title, state: r.state, audience: r.audience, data: r.data, deleted: r.deleted_at !== null }]));
}

/** One command transaction, a change seen, an undo, and the graph as it was (created objects gone). */
async function undoRoundTrip(who: Who, steps: Array<{ command: string; input: unknown }>) {
  const before = await graph();
  const b = await sys.k.executeBatch({ ...who, steps });
  expect(await graph()).not.toEqual(before);
  const u = await sys.k.undo({ tenantId: who.tenantId, actorId: who.actorId, txId: b.txId });
  expect(u.conflicts).toEqual([]);
  const back = await graph();
  for (const [id, s] of before) expect({ id, ...back.get(id) }).toEqual({ id, ...s });
  for (const [id, s] of back) if (!before.has(id)) expect({ id, deleted: s.deleted }).toEqual({ id, deleted: true });
  return b.results as Array<Record<string, string>>;
}

let general: { id: string; discussionId: string };

beforeAll(async () => {
  sys = await boot('koles_test_messenger', [messenger]);
  await sys.admin.query(`insert into core.membership (tenant_id, account_id, role) values ($1, $2, 'guest') on conflict do nothing`, [DEV.acme, DEV.bob]);
  general = (await sys.k.query({ tenantId: DEV.acme, actorId: DEV.alex, command: 'messenger.channel.find', input: { name: 'general' } })) as typeof general;
});
afterAll(() => sys?.close());

describe('who sees what (D41, ADR 0018 §2)', () => {
  it('#general comes with the module; every member sees public channels at once (no entering), a guest does not', async () => {
    expect(general).toBeTruthy();
    expect(await sees(DEV.alex, general.id)).toBe(true);
    expect(await sees(DEV.maria, general.id)).toBe(true); // never opened the space: the core's members marker (ADR 0019)
    expect(await sees(DEV.maria, general.discussionId)).toBe(true); // the discussion follows the channel
    expect(await audienceOf(general.id)).toEqual(sorted([AUDIENCE_MEMBERS, DEV.alex]));
    expect(await sees(DEV.bob, general.id)).toBe(false);
    expect(await sees(DEV.bob, general.discussionId)).toBe(false);
    expect(await sys.k.query({ tenantId: DEV.acme, actorId: DEV.bob, command: 'messenger.channel.find', input: { name: 'general' } })).toBeNull();
    expect(await sys.k.query({ tenantId: DEV.acme, actorId: DEV.maria, command: 'messenger.channel.find', input: { name: 'general' } })).toEqual(general);
  });

  it('a channel’s audience is its discussion’s: public — the members marker and its members, private — its members; messages follow', async () => {
    const pub = await run(A, 'messenger.channel.create', { name: 'Public Room', topic: 'open' });
    const priv = await run(A, 'messenger.channel.create', { name: 'secret', isPrivate: true, memberIds: [DEV.maria] });
    expect((await channelOf(pub.id)).data.name).toBe('public-room');
    expect(await audienceOf(pub.id)).toEqual(sorted([AUDIENCE_MEMBERS, DEV.alex]));
    expect(await audienceOf(pub.discussionId)).toEqual(await audienceOf(pub.id));
    expect(await audienceOf(priv.discussionId)).toEqual(sorted([DEV.alex, DEV.maria]));
    const m = await post(A, priv.discussionId, 'only the two of us');
    expect((await page(sys.k, DEV.acme, DEV.maria, { type: 'core.message', aclRef: priv.discussionId })).entities.map((e) => e.id)).toContain(m);
    // Maria out of the private channel: the channel, its discussion and its messages leave her (no message row rewritten)
    const logBefore = Number((await sys.admin.query(`select count(*) from core.sync_log where entity_id = $1`, [m])).rows[0].count);
    await run(A, 'messenger.member.remove', { id: priv.id, accountId: DEV.maria });
    expect(await sees(DEV.maria, priv.id)).toBe(false);
    expect(await sees(DEV.maria, priv.discussionId)).toBe(false);
    expect((await page(sys.k, DEV.acme, DEV.maria, { type: 'core.message', aclRef: priv.discussionId })).entities).toEqual([]);
    expect(Number((await sys.admin.query(`select count(*) from core.sync_log where entity_id = $1`, [m])).rows[0].count)).toBe(logBefore);
    expect(await fails(M, 'messenger.channel.join', { id: priv.id })).toBe('not_found');
    expect(await fails(A, 'messenger.channel.create', { name: 'public-room' })).toBe('conflict');
  });

  it('a guest sees only the channels they are in: bootstrap, pages, search', async () => {
    const theirs = await run(A, 'messenger.channel.create', { name: 'with-guest', memberIds: [DEV.bob] });
    const other = await run(A, 'messenger.channel.create', { name: 'members-only' });
    const word = `zq${randomUUID().slice(0, 6)}`;
    await post(A, theirs.discussionId, `${word} for the guest too`);
    await post(A, other.discussionId, `${word} not for the guest`);
    const mine = (await seen(DEV.bob)).filter((e) => e.type === CHANNEL).map((e) => e.id);
    expect(mine).toEqual([theirs.id]);
    expect(await sees(DEV.bob, other.discussionId)).toBe(false);
    expect((await page(sys.k, DEV.acme, DEV.bob, { type: 'core.message', aclRef: other.discussionId })).entities).toEqual([]);
    const forGuest = await post(A, theirs.discussionId, `${word} again`);
    const hits = (await search(sys.k, DEV.acme, DEV.bob, { q: word })).map((h) => h.id);
    expect(hits).toContain(forGuest);
    const all = (await search(sys.k, DEV.acme, DEV.alex, { q: word })).filter((h) => h.type === 'core.message');
    expect(all.length).toBe(3);
    expect(hits.filter((id) => all.some((h) => h.id === id))).toHaveLength(2); // the other channel's message is not the guest's
    // a guest creates, joins and invites nothing
    expect(await fails(G, 'messenger.channel.create', { name: 'guest-room' })).toBe('forbidden');
    expect(await fails(G, 'messenger.channel.join', { id: other.id })).toBe('forbidden');
    expect(await fails(G, 'messenger.dm.open', { memberIds: [DEV.alex] })).toBe('forbidden');
    // a member made a guest loses the public channels they are not in — at once, live, with no row of the channel rewritten;
    // made a member again, gets them back (ADR 0019 §1)
    const joined = await run(A, 'messenger.channel.create', { name: 'maria-stays', memberIds: [DEV.maria] });
    const rows = async () => Number((await sys.admin.query(`select count(*)::int as n from core.sync_log where entity_id = any($1::uuid[])`, [[other.id, other.discussionId, joined.id, joined.discussionId]])).rows[0].n);
    const before = await rows();
    const start = await head();
    await run(A, 'core.member.setRole', { accountId: DEV.maria, role: 'guest' });
    try {
      expect(await sees(DEV.maria, other.id)).toBe(false);
      expect(await sees(DEV.maria, joined.id)).toBe(true); // a channel she is in stays
      const lost = await stream(DEV.maria, start);
      expect(deletes(lost)).toEqual(expect.arrayContaining([other.id, other.discussionId]));
      expect(deletes(lost)).not.toContain(joined.id);
      expect(acl(lost)).toContain(`narrowed:${other.discussionId}`);
    } finally {
      await run(A, 'core.member.setRole', { accountId: DEV.maria, role: 'member' });
    }
    expect(await sees(DEV.maria, other.id)).toBe(true);
    expect(await rows()).toBe(before); // criterion: 0 rows for the channels' entities
    const back = await stream(DEV.maria, start);
    expect(upserts(back)).toEqual(expect.arrayContaining([other.id, other.discussionId]));
  });

  it('a guest made a member finds public channels live — stream, search, AI context, the inbox; demoted, loses them', async () => {
    const ch = await run(A, 'messenger.channel.create', { name: 'open-to-members', mode: 'chat' });
    const word = `zr${randomUUID().slice(0, 6)}`;
    const m = await post(A, ch.discussionId, `${word} public news`);
    const ai = async (who: string) => (await buildContext(sys.k, { tenantId: DEV.acme, actorId: who, text: `${word} news`, today: '2026-09-29' })).candidates.map((c) => c.id);
    expect(await ai(DEV.bob)).not.toContain(m);
    expect((await search(sys.k, DEV.acme, DEV.bob, { q: word })).map((h) => h.id)).not.toContain(m);
    const start = await head();
    await run(A, 'core.member.setRole', { accountId: DEV.bob, role: 'member' });
    try {
      const opened = await stream(DEV.bob, start);
      expect(upserts(opened)).toEqual(expect.arrayContaining([ch.id, ch.discussionId, general.id]));
      expect(acl(opened)).toContain(`widened:${ch.discussionId}`);
      expect((await page(sys.k, DEV.acme, DEV.bob, { type: 'core.message', aclRef: ch.discussionId })).entities.map((e) => e.id)).toContain(m);
      expect((await search(sys.k, DEV.acme, DEV.bob, { q: word })).map((h) => h.id)).toContain(m);
      expect(await ai(DEV.bob)).toContain(m);
      // mentioned as a member: the item is his; made a guest again — the item goes with the channel
      const ping = await post(A, ch.discussionId, `${word} @Bob look`, { mentions: [DEV.bob] });
      const item = (await seen(DEV.bob)).find((e) => e.type === 'core.inbox_item' && e.data.subjectId === ping);
      expect(item).toBeTruthy();
      const down = await head();
      await run(A, 'core.member.setRole', { accountId: DEV.bob, role: 'guest' });
      const closed = await stream(DEV.bob, down);
      expect(deletes(closed)).toEqual(expect.arrayContaining([ch.id, ch.discussionId, item!.id]));
      expect(await sees(DEV.bob, item!.id)).toBe(false);
      expect(await ai(DEV.bob)).not.toContain(m);
    } finally {
      await sys.admin.query(`update core.membership set role = 'guest' where tenant_id = $1 and account_id = $2`, [DEV.acme, DEV.bob]);
    }
  });

  it('DMs: 1:1 and a group, one per set of people, private, always chat', async () => {
    const one = await run(A, 'messenger.dm.open', { memberIds: [DEV.maria] });
    expect(one.existed).toBe(false);
    expect((await run(M, 'messenger.dm.open', { memberIds: [DEV.alex] })).id).toBe(one.id);
    const c = await channelOf(one.id);
    expect(c.data).toMatchObject({ kind: 'dm', mode: 'chat', isPrivate: true, memberIds: sorted([DEV.alex, DEV.maria]) });
    expect(c.audience).toEqual(sorted([DEV.alex, DEV.maria]));
    const group = await run(A, 'messenger.dm.open', { memberIds: [DEV.maria, DEV.bob] });
    expect(group.id).not.toBe(one.id);
    expect(await sees(DEV.bob, group.id)).toBe(true); // a guest can be written to
    expect(await fails(A, 'messenger.channel.setMode', { id: one.id, mode: 'threads' })).toBe('bad_input');
    expect(await fails(A, 'messenger.channel.leave', { id: one.id })).toBe('bad_input');
    await run(G, 'messenger.channel.leave', { id: group.id });
    expect(await sees(DEV.bob, group.id)).toBe(false);
  });
});

describe('every change has an undo (ADR 0016 §4)', () => {
  let ch: { id: string; discussionId: string };
  beforeAll(async () => {
    ch = await run(A, 'messenger.channel.create', { name: 'undo-room', memberIds: [] });
  });

  it('create a channel (public, private) and open a DM → undo: gone, their discussions archived', async () => {
    const [pub] = await undoRoundTrip(A, [{ command: 'messenger.channel.create', input: { name: 'ephemeral' } }]);
    expect(await sees(DEV.alex, pub!.id!)).toBe(false);
    await undoRoundTrip(A, [{ command: 'messenger.channel.create', input: { name: 'ephemeral-2', isPrivate: true, memberIds: [DEV.maria] } }]);
    await undoRoundTrip(A, [{ command: 'messenger.dm.open', input: { memberIds: [DEV.bob] } }]);
    // the name is free again
    expect((await run(A, 'messenger.channel.create', { name: 'ephemeral' })).id).toBeTruthy();
  });

  it('rename, topic, mode, archive / restore', async () => {
    await undoRoundTrip(A, [{ command: 'messenger.channel.update', input: { id: ch.id, name: 'undo-renamed', topic: 'new line' } }]);
    await undoRoundTrip(A, [{ command: 'messenger.channel.setMode', input: { id: ch.id, mode: 'chat' } }]);
    await undoRoundTrip(A, [{ command: 'messenger.channel.archive', input: { id: ch.id } }]);
    await run(A, 'messenger.channel.archive', { id: ch.id });
    expect((await channelOf(ch.id)).state).toBe('archived');
    await undoRoundTrip(A, [{ command: 'messenger.channel.restore', input: { id: ch.id } }]);
    await run(A, 'messenger.channel.restore', { id: ch.id });
    expect((await channelOf(ch.id)).data.archived).toBe(false);
  });

  it('join / leave, add / remove a member (a guest too)', async () => {
    await undoRoundTrip(M, [{ command: 'messenger.channel.join', input: { id: ch.id } }]);
    await run(M, 'messenger.channel.join', { id: ch.id });
    await undoRoundTrip(M, [{ command: 'messenger.channel.leave', input: { id: ch.id } }]);
    await undoRoundTrip(A, [{ command: 'messenger.member.add', input: { id: ch.id, accountId: DEV.bob } }]);
    expect(await sees(DEV.bob, ch.id)).toBe(false);
    await run(A, 'messenger.member.add', { id: ch.id, accountId: DEV.bob });
    expect(await sees(DEV.bob, ch.id)).toBe(true);
    await undoRoundTrip(A, [{ command: 'messenger.member.remove', input: { id: ch.id, accountId: DEV.bob } }]);
    // leaving a private channel and undoing it: the one who left sees it again
    const priv = await run(A, 'messenger.channel.create', { name: 'undo-private', isPrivate: true, memberIds: [DEV.maria] });
    await undoRoundTrip(M, [{ command: 'messenger.channel.leave', input: { id: priv.id } }]);
    expect(await sees(DEV.maria, priv.id)).toBe(true);
    expect(await audienceOf(priv.discussionId)).toEqual(sorted([DEV.alex, DEV.maria]));
  });

  it('a topic title and a status line', async () => {
    const t = await run(A, 'messenger.channel.create', { name: 'undo-topics', mode: 'threads' });
    const root = await post(A, t.discussionId, 'A topic without a title');
    await undoRoundTrip(A, [{ command: 'messenger.topic.setTitle', input: { channelId: t.id, messageId: root, title: 'First title' } }]);
    await run(A, 'messenger.topic.setTitle', { channelId: t.id, messageId: root, title: 'Kept title' });
    await undoRoundTrip(A, [{ command: 'messenger.topic.setTitle', input: { channelId: t.id, messageId: root, title: 'Second title' } }]);
    const titles = await page(sys.k, DEV.acme, DEV.alex, { type: TOPIC, aclRef: t.discussionId });
    expect(titles.entities.map((e) => e.data.title)).toEqual(['Kept title']);
    const reply = await post(A, t.discussionId, 'a reply', { parentId: root });
    expect(await fails(A, 'messenger.topic.setTitle', { channelId: t.id, messageId: reply, title: 'no' })).toBe('bad_input');
    await undoRoundTrip(M, [{ command: 'messenger.status.set', input: { emoji: '🌴', text: 'Away' } }]);
    await run(M, 'messenger.status.set', { emoji: '🌴', text: 'Away' });
    await undoRoundTrip(M, [{ command: 'messenger.status.set', input: { text: 'Back' } }]);
  });

  it('the sidebar’s arrangement (starred, channel order)', async () => {
    await undoRoundTrip(A, [{ command: 'messenger.sidebar.arrange', input: { starred: [ch.id], channelOrder: [] } }]);
    await run(A, 'messenger.sidebar.arrange', { starred: [ch.id] });
    await undoRoundTrip(A, [{ command: 'messenger.sidebar.arrange', input: { starred: [], channelOrder: [ch.id] } }]);
    const pref = (await seen(DEV.alex)).find((e) => e.type === SIDEBAR_PREF)!;
    expect(pref.data).toMatchObject({ starred: [ch.id], channelOrder: [] });
    expect(await sees(DEV.maria, pref.id)).toBe(false); // one person's
  });

  it('the inverse commands are the undo’s only', async () => {
    expect(await fails(A, 'messenger.channel.revert', { id: ch.id, name: 'x', topic: '', isPrivate: false, mode: 'chat', memberIds: [], archived: false })).toBe('forbidden');
    expect(await fails(A, 'messenger.channel.discard', { id: ch.id })).toBe('forbidden');
    expect(await fails(A, 'messenger.read.track', { kind: 'posted', messageId: randomUUID(), discussionId: ch.discussionId, parentId: null, authorId: DEV.maria, createdAt: new Date().toISOString() })).toBe('forbidden');
  });
});

describe('read state (D25): counted as messages arrive, cleared by reading', () => {
  it('chat: Maria’s messages count for Alex, not for her; a read clears; “New” starts at the mark', async () => {
    const c = await run(A, 'messenger.channel.create', { name: 'reading', mode: 'chat', memberIds: [DEV.maria] });
    const before = await readOf(DEV.alex, c.id);
    expect(before).toMatchObject({ unreadTop: 0, unreadAll: 0 });
    const first = await post(M, c.discussionId, 'one');
    await post(M, c.discussionId, 'two');
    await post(M, c.discussionId, 'in a thread', { parentId: first });
    const counted = await until(async () => {
      const r = await readOf(DEV.alex, c.id);
      return r && r.unreadAll === 3 ? r : null;
    });
    expect(counted).toMatchObject({ unreadTop: 2, unreadAll: 3 });
    expect(counted.topics[first]).toMatchObject({ n: 2, top: true });
    expect((await readOf(DEV.maria, c.id))!.unreadAll).toBe(0); // her own
    await run(A, 'messenger.read.topic', { channelId: c.id, messageId: first });
    expect(await readOf(DEV.alex, c.id)).toMatchObject({ unreadTop: 1, unreadAll: 1 });
    await run(A, 'messenger.read.mark', { channelId: c.id });
    const after = (await readOf(DEV.alex, c.id))!;
    expect(after).toMatchObject({ unreadTop: 0, unreadAll: 0, topics: {} });
    expect(Date.parse(after.lastReadAt)).toBeGreaterThan(Date.parse(before!.lastReadAt));
    // a read state is its person's only
    const rs = (await seen(DEV.alex)).find((e) => e.type === READ_STATE && e.data.channelId === c.id)!;
    expect(await sees(DEV.maria, rs.id)).toBe(false);
  });

  it('threads: a reply in a topic counts; switching the mode loses no message', async () => {
    const c = await run(M, 'messenger.channel.create', { name: 'reading-threads', memberIds: [DEV.alex] });
    const root = await post(M, c.discussionId, 'topic');
    await post(M, c.discussionId, 'reply', { parentId: root });
    await until(async () => (await readOf(DEV.alex, c.id))?.unreadAll === 2);
    await run(M, 'messenger.channel.setMode', { id: c.id, mode: 'chat' });
    await run(M, 'messenger.channel.setMode', { id: c.id, mode: 'threads' });
    expect((await page(sys.k, DEV.acme, DEV.alex, { type: 'core.message', aclRef: c.discussionId })).entities).toHaveLength(2);
    await run(A, 'messenger.read.topic', { channelId: c.id, messageId: root });
    expect(await readOf(DEV.alex, c.id)).toMatchObject({ unreadTop: 0, unreadAll: 0 });
  });
});

describe('the channel carries its discussion (M1 gate): name, archive, deleted messages, a message by id', () => {
  it('renamed → the discussion’s title follows; archived → read-only: history readable, post / edit / react refused; restored → writable; undo too', async () => {
    const c = await run(A, 'messenger.channel.create', { name: 'carry', mode: 'chat', memberIds: [DEV.maria] });
    await run(A, 'messenger.channel.update', { id: c.id, name: 'carried' });
    const title = async () => (await sys.admin.query(`select title from core.discussion where id = $1`, [c.discussionId])).rows[0].title as string;
    expect(await title()).toBe('#carried');
    const before = await post(M, c.discussionId, 'before the archive');
    await run(A, 'messenger.channel.archive', { id: c.id });
    expect(await fails(M, 'core.message.post', { id: randomUUID(), discussionId: c.discussionId, body: 'into the archive' })).toBe('conflict');
    expect(await fails(M, 'core.message.post', { id: randomUUID(), discussionId: c.discussionId, body: 'a reply', parentId: before })).toBe('conflict');
    expect(await fails(M, 'core.message.edit', { id: before, body: 'rewritten' })).toBe('conflict');
    expect(await fails(A, 'core.message.react', { id: before, emoji: '👍' })).toBe('conflict');
    expect(await fails(A, 'core.message.unreact', { id: before, emoji: '👍' })).toBe('conflict');
    expect((await channelOf(c.id)).state).toBe('archived'); // the channel stays
    // ADR 0019 §2: its history stays readable — the discussion is read-only, not archived
    const d = (await sys.admin.query(`select archived_at, read_only from core.discussion where id = $1`, [c.discussionId])).rows[0];
    expect(d).toEqual({ archived_at: null, read_only: true });
    expect(await sees(DEV.maria, c.discussionId)).toBe(true);
    expect((await page(sys.k, DEV.acme, DEV.maria, { type: 'core.message', aclRef: c.discussionId })).entities.map((e) => e.id)).toContain(before);
    expect((await search(sys.k, DEV.acme, DEV.maria, { q: 'before the archive' })).map((h) => h.id)).toContain(before);
    await run(A, 'messenger.channel.restore', { id: c.id });
    expect(await post(M, c.discussionId, 'after the restore')).toBeTruthy();
    await until(async () => (await readOf(DEV.alex, c.id))?.unreadTop === 2); // the counters settle before the undo checks
    // the undo of an archive brings the discussion back too; the undo of a rename its title
    await undoRoundTrip(A, [{ command: 'messenger.channel.archive', input: { id: c.id } }]);
    await undoRoundTrip(A, [{ command: 'messenger.channel.update', input: { id: c.id, name: 'renamed-again' } }]);
    expect(await title()).toBe('#carried');
    expect(await post(M, c.discussionId, 'after the undo')).toBeTruthy();
  });

  it('a deleted message leaves the unread counts, a restored one comes back to them; a read one changes nothing', async () => {
    const c = await run(A, 'messenger.channel.create', { name: 'deletions', mode: 'chat', memberIds: [DEV.maria] });
    const one = await post(M, c.discussionId, 'one');
    const two = await post(M, c.discussionId, 'two');
    await until(async () => (await readOf(DEV.alex, c.id))?.unreadTop === 2);
    await run(M, 'core.message.delete', { id: two });
    await until(async () => (await readOf(DEV.alex, c.id))?.unreadTop === 1);
    await run(M, 'core.message.restore', { id: two });
    await until(async () => (await readOf(DEV.alex, c.id))?.unreadTop === 2);
    await run(A, 'messenger.read.mark', { channelId: c.id });
    await run(M, 'core.message.delete', { id: one });
    await new Promise((r) => setTimeout(r, 500));
    expect(await readOf(DEV.alex, c.id)).toMatchObject({ unreadTop: 0, unreadAll: 0 });
  });

  it('a message is read by id in the reader’s rights (a search hit not loaded yet): GET /v1/entities/:id', async () => {
    const c = await run(A, 'messenger.channel.create', { name: 'by-id', isPrivate: true });
    const m = await post(A, c.discussionId, 'find me by id');
    expect((await entityById(sys.k, DEV.acme, DEV.alex, m))?.data).toMatchObject({ discussionId: c.discussionId, parentModule: 'messenger' });
    expect(await entityById(sys.k, DEV.acme, DEV.maria, m)).toBeNull(); // not in the private channel
  });
});

describe('the inbox (K4): a mention in a channel', () => {
  it('lands with the mentioned person and opens the channel’s discussion', async () => {
    const c = await run(A, 'messenger.channel.create', { name: 'mentions', memberIds: [DEV.maria] });
    const m = await post(A, c.discussionId, 'Hey @Maria, have a look', { mentions: [DEV.maria] });
    const item = (await seen(DEV.maria)).find((e) => e.type === 'core.inbox_item' && e.data.subjectId === m);
    expect(item?.data).toMatchObject({ kind: 'core.mention', openId: c.discussionId });
    expect((await seen(DEV.alex)).some((e) => e.type === 'core.inbox_item' && e.data.subjectId === m)).toBe(false);
  });
});

describe('the module off hides everything of it; on brings it back (module-contract rule 6)', () => {
  it('channels, their discussions, messages, titles, read states — bootstrap, pages, search', async () => {
    const c = await run(A, 'messenger.channel.create', { name: 'switch', mode: 'threads' });
    const word = `zw${randomUUID().slice(0, 6)}`;
    const root = await post(A, c.discussionId, `${word} survives the switch`);
    await run(A, 'messenger.topic.setTitle', { channelId: c.id, messageId: root, title: `${word} title` });
    const ours = (es: Array<{ id: string }>) => es.filter((e) => [c.id, c.discussionId].includes(e.id));
    expect(ours(await seen(DEV.alex))).toHaveLength(2);
    await sys.k.setEnabled(DEV.acme, DEV.alex, 'messenger', false);
    try {
      expect(ours(await seen(DEV.alex))).toHaveLength(0);
      expect((await seen(DEV.alex)).some((e) => e.module === 'messenger')).toBe(false);
      expect((await page(sys.k, DEV.acme, DEV.alex, { type: 'core.message', aclRef: c.discussionId })).entities).toEqual([]);
      expect(await search(sys.k, DEV.acme, DEV.alex, { q: word })).toEqual([]);
      expect(await fails(A, 'messenger.channel.create', { name: 'while-off' })).toBe('module_disabled');
    } finally {
      await sys.k.setEnabled(DEV.acme, DEV.alex, 'messenger', true);
    }
    expect(ours(await seen(DEV.alex))).toHaveLength(2);
    expect((await page(sys.k, DEV.acme, DEV.alex, { type: 'core.message', aclRef: c.discussionId })).entities.map((e) => e.id)).toEqual([root]);
    const hits = await search(sys.k, DEV.acme, DEV.alex, { q: word });
    expect(hits.map((h) => h.type).toSorted()).toEqual(['core.message', TOPIC]);
  });
});

describe('spaces (D37): team spaces get the messenger, a personal one does not', () => {
  it('a personal space → off; made a team → on, with #general', async () => {
    expect(sys.k.switchesOnIn('messenger', 'personal')).toBe(false);
    const owner = randomUUID();
    await sys.admin.query(`insert into core.account (id, email, name, email_verified) values ($1, $2, 'Pat', true)`, [owner, `pat-${owner.slice(0, 6)}@gmail.com`]);
    const space = randomUUID();
    await sys.k.execute({ tenantId: space, actorId: owner, source: 'ui', command: 'core.space.create', input: { name: 'Personal', kind: 'personal' } });
    const enabled = async () => (await sys.admin.query(`select module from core.tenant_module where tenant_id = $1 and enabled`, [space])).rows.map((r) => r.module as string);
    expect(await enabled()).not.toContain('messenger');
    await sys.k.execute({ tenantId: space, actorId: owner, source: 'ui', command: 'core.space.makeTeam', input: { name: 'Pat & Co' } });
    expect(await enabled()).toContain('messenger');
    expect((await bootstrap(sys.k, space, owner)).entities.some((e) => e.type === CHANNEL && e.title === '#general')).toBe(true);
  });
});

describe('the dev seed (D46)', () => {
  it('channels, a DM, topics and a few hundred messages — and runs again without changes', async () => {
    await seedMessenger(sys.k);
    await seedMessenger(sys.k); // idempotent by command keys
    const names = (await seen(DEV.alex)).filter((e) => e.type === CHANNEL).map((e) => (e.data as unknown as ChannelData).name);
    expect(names).toEqual(expect.arrayContaining(['general', 'product', 'launch', 'design', null]));
    const n = Number((await sys.admin.query(`select count(*) from core.entity where tenant_id = $1 and type = 'core.message'`, [DEV.acme])).rows[0].count);
    expect(n).toBeGreaterThan(250);
    const mentions = Number((await sys.admin.query(`select count(*) from core.inbox_item where tenant_id = $1`, [DEV.acme])).rows[0].count);
    expect(mentions).toBeLessThanOrEqual(2); // only the mention tests above (the inbox, a guest made a member)
  });
});
