/**
 * The messenger's browser model without a browser (plan § M1): routes of the screen, the sidebar (sections, order, unread
 * counts by mode, bold rows), the rail's total, where “New” goes, a topic's last activity, the unread counters the server
 * and the predictors share, names, and the optimistic predictions of the commands.
 */
import type { ReactElement } from 'react';
import { describe, expect, it } from 'vitest';
import { AUDIENCE_MEMBERS, mentionable, type ClientEntity, type PredictContext } from '@koles/client';
import { channelName, channelsOf, decisionsPath, firstUnreadIndex, lastActivity, moveBefore, route, sidebarOrder, totalUnread } from '../src/client/model.ts';
import { decisionActions, decisionKeys, draftText } from '../src/client/decisions.tsx';
import { messengerSidebar } from '../src/client/sidebar.tsx';
import { makePredictors } from '../src/client/predictors.ts';
import { CHANNEL, DECISION, READ_STATE, channelAudience, countMessage, normalizeName, readTopicCounts, unreadOf, type ChannelData, type ReadStateData } from '../src/shared.ts';

const ME = 'me';
const channel = (id: string, over: Partial<ChannelData> = {}): ClientEntity => ({
  id,
  type: CHANNEL,
  module: 'messenger',
  title: `#${id}`,
  state: 'open',
  version: 1,
  data: { kind: 'channel', name: id, topic: '', isPrivate: false, mode: 'threads', discussionId: `d-${id}`, memberIds: [ME, 'maria'], createdBy: ME, createdAt: '2026-09-28T10:00:00.000Z', archived: false, ...over }
});
const read = (channelId: string, over: Partial<ReadStateData> = {}): ClientEntity => ({
  id: `r-${channelId}`,
  type: READ_STATE,
  module: 'messenger',
  title: 'Read state',
  state: 'open',
  version: 1,
  data: { channelId, accountId: ME, lastReadAt: '2026-09-28T10:00:00.000Z', unreadTop: 0, unreadAll: 0, topics: {}, createdAt: '2026-09-28T10:00:00.000Z', ...over }
});
const people = { account: { id: ME }, members: [{ id: ME, name: 'Me', email: 'me@x.test', role: 'owner' }, { id: 'maria', name: 'Maria', email: 'm@x.test', role: 'member' }, { id: 'bob', name: 'Bob', email: 'b@x.test', role: 'guest' }] } as unknown as Parameters<typeof channelName>[1];

describe('routes', () => {
  it('home, a channel, a topic, browse, go/<id>, anything else', () => {
    expect(route([])).toEqual({ kind: 'home' });
    expect(route(['c', 'x'])).toEqual({ kind: 'channel', id: 'x' });
    expect(route(['c', 'x', 't', 'm'])).toEqual({ kind: 'topic', id: 'x', rootId: 'm' });
    expect(route(['browse'])).toEqual({ kind: 'browse' });
    expect(route(['go', 'y'])).toEqual({ kind: 'go', id: 'y' });
    expect(route(['c', 'x', 'q'])).toEqual({ kind: 'unknown', path: 'c/x/q' });
  });
});

describe('unread and the sidebar', () => {
  const list = channelsOf(
    [
      channel('product', { mode: 'threads' }),
      channel('general', { mode: 'chat' }),
      channel('design', { memberIds: ['maria'] }), // not mine
      channel('old', { archived: true }),
      channel('dm1', { kind: 'dm', name: null, isPrivate: true, mode: 'chat', memberIds: [ME, 'maria'], createdAt: '2026-09-28T09:00:00.000Z' }),
      channel('dm2', { kind: 'dm', name: null, isPrivate: true, mode: 'chat', memberIds: [ME, 'maria', 'bob'] }),
    ],
    [read('product', { unreadTop: 1, unreadAll: 4 }), read('general', { unreadTop: 2, unreadAll: 5 }), read('old', { unreadTop: 3, unreadAll: 3 }), read('dm1', { unreadTop: 1, unreadAll: 1 })],
    new Map([['d-dm1', { id: 'd-dm1', type: 'core.discussion', module: 'core', title: '', state: 'open', version: 1, data: { lastMessageAt: '2026-09-28T12:00:00.000Z' } }]]),
    ME,
  );
  const by = (id: string) => list.find((c) => c.id === id)!;

  it('a channel counts by its mode (threads — every message, chat and DMs — the top level); archived or not mine — nothing', () => {
    expect(by('product').unread).toBe(4);
    expect(by('general').unread).toBe(2);
    expect(by('dm1').unread).toBe(1);
    expect(by('design').unread).toBe(0);
    expect(by('old').unread).toBe(0);
    expect(totalUnread(list)).toBe(7);
    expect(unreadOf('threads', { unreadTop: 1, unreadAll: 4 })).toBe(4);
    expect(unreadOf('chat', undefined)).toBe(0);
  });

  it('Channels (mine, live, by name, then Browse) and Direct messages (newest first); bold with a count; active row', () => {
    const { channels, dms } = sidebarOrder(list);
    expect(channels.map((c) => c.id)).toEqual(['general', 'product']);
    expect(dms.map((c) => c.id)).toEqual(['dm1', 'dm2']);
    const s = messengerSidebar(list, route(['c', 'general']), people, { channel: true, dm: true });
    expect(s.map((x) => x.id)).toEqual(['channels', 'dms', 'decisions']); // M2: the decision log after the conversations
    expect(s[0]!.rows.map((r) => r.testId)).toEqual(['messenger-nav-channel-general', 'messenger-nav-channel-product', 'messenger-nav-browse']);
    expect(s[0]!.rows[0]).toMatchObject({ label: 'general', count: 2, unread: true, active: true, sub: 'c/general' });
    expect(s[1]!.rows.map((r) => r.label)).toEqual(['Maria', 'Maria, Bob']);
    expect(s[0]!.action?.testId).toBe('messenger-new-channel');
    expect(messengerSidebar(list, route([]), people, { channel: false, dm: false })[0]!.action).toBeUndefined(); // a guest
  });

  it('the lock of a private channel is read out; a public one and a DM say nothing more than their name', () => {
    const some = channelsOf([channel('open'), channel('secret', { isPrivate: true }), channel('dm', { kind: 'dm', name: null, isPrivate: true, mode: 'chat', memberIds: [ME, 'maria'] })], [], new Map(), ME);
    const icons = messengerSidebar(some, route([]), people, { channel: true, dm: true }).flatMap((x) => x.rows).map((r) => [r.id, (r.icon as ReactElement<{ label?: string }> | undefined)?.props.label]);
    expect(Object.fromEntries(icons)).toMatchObject({ open: undefined, secret: 'Private', dm: undefined });
  });

  it('Starred first, in my order (channels and DMs); my channel order, then by name; a drop / ⌥↑↓ rearranges', () => {
    const calls: unknown[] = [];
    const s = messengerSidebar(list, route([]), people, { channel: true, dm: true }, { starred: ['dm1', 'general'], channelOrder: ['product'] }, (x) => calls.push(x));
    expect(s.map((x) => x.id)).toEqual(['starred', 'channels', 'dms', 'decisions']);
    expect(s[0]!.rows.map((r) => r.id)).toEqual(['dm1', 'general']);
    expect(s[1]!.rows.map((r) => r.id)).toEqual(['product', 'browse']);
    expect(s[2]!.rows.map((r) => r.id)).toEqual(['dm2']);
    s[0]!.drop!('product', 'dm1'); // a channel dropped into Starred, before dm1
    s[1]!.drop!('general', 'product'); // out of Starred, before product
    s[2]!.drop!('dm1', null); // a DM back to Direct messages
    s[1]!.drop!('dm2', null); // a DM is not a channel: nothing
    expect(calls).toEqual([{ starred: ['product', 'dm1', 'general'] }, { starred: ['dm1'], channelOrder: ['general', 'product'] }, { starred: ['general'] }]);
    const { channels } = sidebarOrder(list, { starred: [], channelOrder: ['product'] });
    expect(channels.map((c) => c.id)).toEqual(['product', 'general']);
    expect(moveBefore(['a', 'b', 'c'], 'c', 'a')).toEqual(['c', 'a', 'b']);
    expect(moveBefore(['a', 'b', 'c'], 'a', null)).toEqual(['b', 'c', 'a']);
  });

  it('names: #channel; a DM — the other people', () => {
    expect(channelName(by('general'), people)).toBe('#general');
    expect(channelName(by('dm2'), people)).toBe('Maria, Bob');
  });
});

const m = (at: string, authorId: string) => ({ data: { createdAt: at, authorId } });

describe('“New”, topics, counters', () => {
  it('“New” — the first top-level message after the mark that someone else wrote', () => {
    const top = [m('2026-09-28T10:00:00Z', 'maria'), m('2026-09-28T11:00:00Z', ME), m('2026-09-28T12:00:00Z', 'maria')];
    expect(firstUnreadIndex(top, '2026-09-28T10:30:00Z', ME)).toBe(2);
    expect(firstUnreadIndex(top, null, ME)).toBe(-1);
  });
  it('a topic’s last activity is its newest reply', () => {
    expect(lastActivity({ data: { createdAt: '2026-09-28T10:00:00Z', lastReplyAt: '2026-09-28T12:00:00Z' } })).toBe('2026-09-28T12:00:00Z');
    expect(lastActivity({ data: { createdAt: '2026-09-28T10:00:00Z', lastReplyAt: null } })).toBe('2026-09-28T10:00:00Z');
  });
  it('counters: a new topic, a reply, a reply to a topic read before; a topic read; a deletion and a restore', () => {
    const mark = '2026-09-28T10:00:00.000Z';
    let r: Parameters<typeof countMessage>[0] = { lastReadAt: mark, unreadTop: 0, unreadAll: 0, topics: {} };
    const step = (x: Parameters<typeof countMessage>[1], by: 1 | -1 = 1) => {
      const c = countMessage(r, x, by);
      if (c) r = { ...r, ...c };
      return c;
    };
    step({ id: 't1', parentId: null, createdAt: '2026-09-28T11:00:00.000Z' });
    step({ id: 'r1', parentId: 't1', createdAt: '2026-09-28T11:05:00.000Z' });
    step({ id: 'r2', parentId: 't0', createdAt: '2026-09-28T11:06:00.000Z' });
    expect(step({ id: 'old', parentId: null, createdAt: '2026-09-28T09:00:00.000Z' })).toBeNull(); // before the mark
    expect(r).toMatchObject({ unreadTop: 1, unreadAll: 3, topics: { t1: { n: 2, top: true }, t0: { n: 1, top: false } } });
    r = { ...r, ...readTopicCounts(r, 't1', '2026-09-28T12:00:00.000Z') };
    expect(r).toMatchObject({ unreadTop: 0, unreadAll: 1, topics: { t1: { n: 0, top: false, readAt: '2026-09-28T12:00:00.000Z' } } });
    // deleting a message of a read topic changes nothing; one still unread leaves the counts, and comes back with it
    expect(step({ id: 'r1', parentId: 't1', createdAt: '2026-09-28T11:05:00.000Z' }, -1)).toBeNull();
    step({ id: 'r2', parentId: 't0', createdAt: '2026-09-28T11:06:00.000Z' }, -1);
    expect(r).toMatchObject({ unreadAll: 0, topics: { t0: { n: 0 } } });
    step({ id: 'r2', parentId: 't0', createdAt: '2026-09-28T11:06:00.000Z' });
    expect(r).toMatchObject({ unreadAll: 1, topics: { t0: { n: 1 } } });
  });
  it('who sees a channel: public — the members marker and its members (a guest added); private and DMs — its members', () => {
    expect(channelAudience({ kind: 'channel', isPrivate: false, memberIds: ['bob'] }, 'M')).toEqual(['M', 'bob']);
    expect(channelAudience({ kind: 'channel', isPrivate: true, memberIds: ['me', 'bob'] }, 'M')).toEqual(['bob', 'me']);
    expect(channelAudience({ kind: 'dm', isPrivate: true, memberIds: ['me', 'maria'] }, 'M')).toEqual(['maria', 'me']);
  });
  it('names are normalised', () => {
    expect(normalizeName('  #Product Team! ')).toBe('product-team');
    expect(normalizeName('Запуск  2026')).toBe('запуск-2026');
  });
});

describe('predictions', () => {
  const store = new Map<string, ClientEntity>([
    ['general', channel('general', { mode: 'chat' })],
    ['r-general', read('general', { unreadTop: 2, unreadAll: 3, topics: { t1: { n: 2, top: true }, t2: { n: 1, top: true } } })],
  ]);
  const p = makePredictors(() => store.values());
  const ctx: PredictContext = { get: (id) => store.get(id), actorId: ME, now: '2026-09-28T13:00:00.000Z' };
  const upserted = (patches: ReturnType<(typeof p)[string]>) => patches.flatMap((x) => (x.op === 'upsert' ? [x.entity] : []));

  it('a new channel shows at once with its discussion and a read state; without ids — nothing', () => {
    const out = upserted(p['messenger.channel.create']!({ id: 'c9', discussionId: 'd9', name: 'New Room', isPrivate: true, memberIds: ['maria'] }, ctx));
    expect(out.map((e) => e.type)).toEqual(['core.discussion', CHANNEL, READ_STATE]);
    expect(out[1]!.data).toMatchObject({ name: 'new-room', isPrivate: true, memberIds: ['maria', ME], mode: 'threads' });
    expect(out[0]!.data).toMatchObject({ ownerModule: 'messenger', audience: ['maria', ME], parentModule: 'messenger' });
    expect(p['messenger.channel.create']!({ name: 'x' }, ctx)).toEqual([]);
    // a public one: the members marker and its members (ADR 0019 §3) — whom the composer offers to mention: everyone but a guest
    const pub = upserted(p['messenger.channel.create']!({ id: 'c8', discussionId: 'd8', name: 'Open' }, ctx));
    const audience = (pub[0]!.data as { audience: string[] }).audience;
    expect(audience).toEqual([AUDIENCE_MEMBERS, ME]);
    const space = [
      { id: ME, name: 'Me', role: 'owner' },
      { id: 'maria', name: 'Maria', role: 'member' },
      { id: 'bob', name: 'Bob', role: 'guest' },
    ];
    expect(mentionable(space, audience, ME).map((x) => x.id)).toEqual(['maria']);
    expect(mentionable(space, [AUDIENCE_MEMBERS, 'bob'], ME).map((x) => x.id)).toEqual(['maria', 'bob']);
  });

  it('a DM that exists is not predicted again; a new one is', () => {
    expect(p['messenger.dm.open']!({ id: 'x', discussionId: 'y', memberIds: ['maria'] }, { ...ctx, get: () => undefined })).toHaveLength(3);
    store.set('dm', channel('dm', { kind: 'dm', name: null, isPrivate: true, mode: 'chat', memberIds: ['maria', ME] })); // sorted, as the server keeps them
    expect(p['messenger.dm.open']!({ id: 'x', discussionId: 'y', memberIds: ['maria'] }, ctx)).toEqual([]);
  });

  it('mode, join / leave, members, archive; read marks and topic reads', () => {
    expect(upserted(p['messenger.channel.setMode']!({ id: 'general', mode: 'threads' }, ctx))[0]!.data).toMatchObject({ mode: 'threads' });
    expect(upserted(p['messenger.channel.leave']!({ id: 'general' }, ctx))[0]!.data).toMatchObject({ memberIds: ['maria'] });
    expect(upserted(p['messenger.member.add']!({ id: 'general', accountId: 'bob' }, ctx))[0]!.data).toMatchObject({ memberIds: ['bob', 'maria', ME] });
    expect(upserted(p['messenger.channel.archive']!({ id: 'general' }, ctx))[0]).toMatchObject({ state: 'archived', data: { archived: true } });
    expect(upserted(p['messenger.read.mark']!({ channelId: 'general' }, ctx))[0]!.data).toMatchObject({ unreadTop: 0, unreadAll: 0, topics: {}, lastReadAt: ctx.now });
    expect(upserted(p['messenger.read.topic']!({ channelId: 'general', messageId: 't1' }, ctx))[0]!.data).toMatchObject({ unreadTop: 1, unreadAll: 1, topics: { t1: { n: 0, top: false, readAt: ctx.now }, t2: { n: 1, top: true } } });
  });
});

/** A store that holds one discussion, read-only or not (what the menu item asks). */
const storeWith = (readOnly: boolean) => ({ visible: () => new Map([['disc', { data: { readOnly } }]]) }) as never;

describe('M2: the decision log, the slots, an AI title', () => {
  it('the log is a route with its scope in the query; a decision opens there', () => {
    expect(route(['decisions'])).toEqual({ kind: 'decisions' });
    expect(decisionsPath()).toBe('decisions');
    expect(decisionsPath({ channel: 'c1', d: 'x' })).toBe('decisions?channel=c1&d=x');
    expect(decisionsPath({ project: 'p1' })).toBe('decisions?project=p1');
  });

  it('`D-3` links to the decision the reader sees, else stays text; the menu item is not offered in a read-only conversation', () => {
    const decision = { id: 'dec', type: DECISION, module: 'messenger', title: 'x', state: 'open', version: 1, data: { key: 'D-3' } } as ClientEntity;
    const ctx = { entities: (t: string) => (t === DECISION ? [decision] : []), get: () => undefined };
    expect(decisionKeys.resolve('D-3', ctx)).toBe('dec');
    expect(decisionKeys.resolve('D-4', ctx)).toBeNull();
    const said = { id: 'm1', discussionId: 'disc', subjectId: null, parentId: null, authorId: 'maria', createdAt: '2026-09-29T10:00:00.000Z', body: 'Decided: we ship on Oct 14.' };
    const items = decisionActions(said, { store: storeWith(false), me: {} as never, open: () => undefined });
    expect(items.map((a) => [a.title, a.command])).toEqual([['Record decision', 'messenger.decision.record']]);
    expect(decisionActions(said, { store: storeWith(true), me: {} as never, open: () => undefined })).toEqual([]);
    expect(draftText(said.body)).toBe('We ship on Oct 14');
  });

  it('a topic title accepted from the AI is predicted with its mark', () => {
    const p = makePredictors(() => []);
    const ctx: PredictContext = { actorId: ME, now: '2026-09-29T10:00:00.000Z', get: (id) => (id === 'general' ? channel('general') : undefined) };
    const one = (i: Record<string, unknown>) => (p['messenger.topic.setTitle']!(i, ctx) as Array<{ entity: ClientEntity }>)[0]!.entity.data;
    expect(one({ id: 't1', channelId: 'general', messageId: 'm1', title: 'Beta date', ai: true })).toMatchObject({ title: 'Beta date', ai: true });
    expect(one({ id: 't1', channelId: 'general', messageId: 'm1', title: 'Beta date' })).toMatchObject({ ai: false });
  });
});
