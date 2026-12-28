/**
 * Optimistic guesses of the messenger's commands (ADR 0004): a new channel, a joined one, a switched mode or a read channel
 * shows at once and is replaced by the server's snapshot when the stream reaches it. What the server derives (a public
 * channel's audience, the discussion of a new channel) arrives with the stream; a new channel's discussion is predicted too,
 * so its composer works before the answer.
 */
import { AUDIENCE_MEMBERS, type ClientEntity, type Patch, type PredictContext, type Predictor } from '@koles/client';
import { dataOf } from './snapshot.ts';
import { AWAY_TEXT, CHANNEL, OBJECT_READ, READ_STATE, SIDEBAR_PREF, STATUS, TOPIC, channelAudience, normalizeName, readTopicCounts, type ChannelData, type ReadStateData, type ObjectReadData, type SidebarPrefData, type StatusData, type TopicData } from '../shared.ts';

// Read complete (K6: a withheld key takes its neutral value); what a prediction writes is the raw snapshot plus its change.
const data = dataOf;
const title = (d: Pick<ChannelData, 'kind' | 'name'>) => (d.kind === 'dm' ? 'Direct message' : `#${d.name}`);

function channelPatch(ctx: PredictContext, id: string, change: (d: ChannelData) => Partial<ChannelData>): Patch[] {
  const e = ctx.get(id);
  if (!e) return [];
  const patch = change(data<ChannelData>(e));
  const next = { ...data<ChannelData>(e), ...patch };
  return [{ op: 'upsert', entity: { ...e, title: title(next), state: next.archived ? 'archived' : 'open', data: { ...e.data, ...patch } } }];
}

function newConversation(i: { id?: string; discussionId?: string }, ctx: PredictContext, d: Omit<ChannelData, 'discussionId' | 'createdBy' | 'createdAt' | 'archived'>): Patch[] {
  if (!i.id || !i.discussionId) return [];
  const full: ChannelData = { ...d, discussionId: i.discussionId, createdBy: ctx.actorId, createdAt: ctx.now, archived: false };
  const audience = channelAudience(d, AUDIENCE_MEMBERS);
  const discussion: ClientEntity = {
    id: i.discussionId,
    type: 'core.discussion',
    module: 'core',
    title: title(d),
    state: 'open',
    version: 0,
    data: { subjectId: null, subjectType: null, ownerModule: 'messenger', title: title(d), messageCount: 0, lastMessageAt: null, createdBy: ctx.actorId, createdAt: ctx.now, audience, parentModule: 'messenger' },
  };
  const read: ReadStateData = { channelId: i.id, accountId: ctx.actorId, lastReadAt: ctx.now, unreadTop: 0, unreadAll: 0, topics: {}, createdAt: ctx.now };
  return [
    { op: 'upsert', entity: discussion },
    { op: 'upsert', entity: { id: i.id, type: CHANNEL, module: 'messenger', title: title(d), state: 'open', version: 0, data: { ...full } } },
    { op: 'upsert', entity: { id: `pending-read:${i.id}`, type: READ_STATE, module: 'messenger', title: 'Read state', state: 'open', version: 0, data: { ...read } } },
  ];
}

function myRead(ctx: PredictContext, channelId: string, all: () => Iterable<ClientEntity>): ClientEntity | undefined {
  for (const e of all()) if (e.type === READ_STATE && data<ReadStateData>(e).channelId === channelId && data<ReadStateData>(e).accountId === ctx.actorId) return e;
  return undefined;
}

/** Where the predictors look up a person's read state or a topic's title (the store's entities; set by the module's background). */
let source: (() => Iterable<ClientEntity>) | null = null;
export const setPredictionSource = (fn: (() => Iterable<ClientEntity>) | null) => {
  source = fn;
};
const storeEntities = () => source?.() ?? [];

export const predictors = makePredictors(storeEntities);

const sorted = (xs: string[]) => [...new Set(xs)].toSorted();

export function makePredictors(entities: () => Iterable<ClientEntity>): Record<string, Predictor> {
  return {
    'messenger.channel.create': (i: { id?: string; discussionId?: string; name: string; topic?: string; isPrivate?: boolean; mode?: 'threads' | 'chat'; memberIds?: string[] }, ctx) =>
      newConversation(i, ctx, { kind: 'channel', name: normalizeName(i.name), topic: i.topic?.trim() ?? '', isPrivate: !!i.isPrivate, mode: i.mode ?? 'threads', memberIds: sorted([ctx.actorId, ...(i.memberIds ?? [])]) }),
    'messenger.dm.open': (i: { id?: string; discussionId?: string; memberIds: string[] }, ctx) => {
      const people = sorted([ctx.actorId, ...i.memberIds]);
      for (const e of entities()) if (e.type === CHANNEL && data<ChannelData>(e).kind === 'dm' && data<ChannelData>(e).memberIds.join() === people.join()) return [];
      return newConversation(i, ctx, { kind: 'dm', name: null, topic: '', isPrivate: true, mode: 'chat', memberIds: people });
    },
    'messenger.channel.update': (i: { id: string; name?: string; topic?: string }, ctx) =>
      channelPatch(ctx, i.id, () => ({ ...(i.name !== undefined ? { name: normalizeName(i.name) } : {}), ...(i.topic !== undefined ? { topic: i.topic.trim() } : {}) })),
    'messenger.channel.setMode': (i: { id: string; mode: 'threads' | 'chat' }, ctx) => channelPatch(ctx, i.id, () => ({ mode: i.mode })),
    'messenger.channel.archive': (i: { id: string }, ctx) => channelPatch(ctx, i.id, () => ({ archived: true })),
    'messenger.channel.restore': (i: { id: string }, ctx) => channelPatch(ctx, i.id, () => ({ archived: false })),
    'messenger.channel.join': (i: { id: string }, ctx) => channelPatch(ctx, i.id, (d) => ({ memberIds: sorted([...d.memberIds, ctx.actorId]) })),
    'messenger.channel.leave': (i: { id: string }, ctx) => channelPatch(ctx, i.id, (d) => ({ memberIds: d.memberIds.filter((x) => x !== ctx.actorId) })),
    'messenger.member.add': (i: { id: string; accountId: string }, ctx) => channelPatch(ctx, i.id, (d) => ({ memberIds: sorted([...d.memberIds, i.accountId]) })),
    'messenger.member.remove': (i: { id: string; accountId: string }, ctx) => channelPatch(ctx, i.id, (d) => ({ memberIds: d.memberIds.filter((x) => x !== i.accountId) })),
    'messenger.read.mark': (i: { channelId: string }, ctx) => {
      const r = myRead(ctx, i.channelId, entities);
      if (!r) return [];
      return [{ op: 'upsert', entity: { ...r, data: { ...r.data, lastReadAt: ctx.now, unreadTop: 0, unreadAll: 0, topics: {} } } }];
    },
    // D31: an object's discussion opened — nothing unread in it at once
    'messenger.object.read': (i: { discussionId: string }, ctx) => {
      for (const e of entities())
        if (e.type === OBJECT_READ && data<ObjectReadData>(e).discussionId === i.discussionId && data<ObjectReadData>(e).accountId === ctx.actorId)
          return [{ op: 'upsert', entity: { ...e, data: { ...e.data, lastReadAt: ctx.now, unread: 0 } } }];
      return [];
    },
    'messenger.read.topic': (i: { channelId: string; messageId: string }, ctx) => {
      const r = myRead(ctx, i.channelId, entities);
      return r ? [{ op: 'upsert', entity: { ...r, data: { ...r.data, ...readTopicCounts(data<ReadStateData>(r), i.messageId, ctx.now) } } }] : [];
    },
    'messenger.topic.setTitle': (i: { id?: string; channelId: string; messageId: string; title: string; ai?: boolean }, ctx) => {
      const channel = ctx.get(i.channelId);
      if (!channel) return [];
      let found: ClientEntity | undefined;
      for (const e of entities()) if (e.type === TOPIC && data<TopicData>(e).messageId === i.messageId) found = e;
      const id = found?.id ?? i.id;
      if (!id) return [];
      const d: TopicData = { channelId: i.channelId, discussionId: data<ChannelData>(channel).discussionId, messageId: i.messageId, title: i.title.trim(), titledBy: ctx.actorId, ai: !!i.ai && !!i.title.trim(), createdAt: found ? data<TopicData>(found).createdAt : ctx.now };
      return [{ op: 'upsert', entity: { id, type: TOPIC, module: 'messenger', title: d.title || 'Untitled topic', state: 'open', version: found?.version ?? 0, aclRef: d.discussionId, data: { ...d } } }];
    },
    'messenger.sidebar.arrange': (i: { id?: string; starred?: string[]; channelOrder?: string[] }, ctx) => {
      let found: ClientEntity | undefined;
      for (const e of entities()) if (e.type === SIDEBAR_PREF && data<SidebarPrefData>(e).accountId === ctx.actorId) found = e;
      const id = found?.id ?? i.id;
      if (!id) return [];
      const prev = found ? data<SidebarPrefData>(found) : { starred: [], channelOrder: [] };
      const d: SidebarPrefData = { accountId: ctx.actorId, starred: [...new Set(i.starred ?? prev.starred)], channelOrder: [...new Set(i.channelOrder ?? prev.channelOrder)] };
      return [{ op: 'upsert', entity: { id, type: SIDEBAR_PREF, module: 'messenger', title: 'Sidebar', state: 'open', version: found?.version ?? 0, data: { ...d } } }];
    },
    'messenger.status.set': (i: { id?: string; emoji?: string; text: string; until?: string | null; away?: boolean }, ctx) => {
      let found: ClientEntity | undefined;
      for (const e of entities()) if (e.type === STATUS && data<StatusData>(e).accountId === ctx.actorId) found = e;
      const id = found?.id ?? i.id;
      if (!id) return [];
      const text = i.text.trim();
      const away = !!i.away;
      // as the server writes it (M4): empty and not away — cleared
      const d: StatusData =
        !text && !away
          ? { accountId: ctx.actorId, emoji: '', text: '', until: null, away: false, updatedAt: ctx.now }
          : { accountId: ctx.actorId, emoji: i.emoji?.trim() ?? '', text, until: i.until ? new Date(i.until).toISOString() : null, away, updatedAt: ctx.now };
      return [{ op: 'upsert', entity: { id, type: STATUS, module: 'messenger', title: d.text || (d.away ? AWAY_TEXT : 'Status'), state: 'open', version: found?.version ?? 0, data: { ...d } } }];
    },
  };
}
