/**
 * messenger — Drizzle schema, the single source of the module's DDL (principle 12, ADR 0016 §5). `pnpm migrations gen
 * messenger <name>` turns a change here into the next up-migration; tenant_id, FORCE RLS and grants are not declared here —
 * the core runner applies them to every table of mod_messenger (ADR 0008).
 *
 * The module owns the settings of a conversation, not the conversation (ADR 0009, ADR 0018 §2, D25): the messages are the
 * core's (`core.message` of the channel's discussion). Plan  § M1.
 */
import { sql } from 'drizzle-orm';
import { boolean, check, index, integer, jsonb, pgSchema, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import type { ChannelKind, ChannelMode, DecisionStatus, ObjectWhy, TopicUnread } from './shared.ts';

const s = pgSchema('mod_messenger');
const at = (name: string) => timestamp(name, { withTimezone: true, mode: 'string' });
const tenant = () => uuid('tenant_id').notNull();

/** A channel or a DM — an object of the graph (`messenger.channel`); its messages live in the core discussion `discussion_id`. */
export const channel = s.table(
  'channel',
  {
    id: uuid().primaryKey(),
    tenantId: tenant(),
    kind: text().$type<ChannelKind>().notNull().default('channel'),
    name: text(),
    topic: text().notNull().default(''),
    isPrivate: boolean('is_private').notNull().default(false),
    mode: text().$type<ChannelMode>().notNull().default('threads'),
    discussionId: uuid('discussion_id').notNull(),
    /** A DM: its people, sorted and joined — one DM per set of people. */
    dmKey: text('dm_key'),
    createdBy: uuid('created_by').notNull(),
    createdAt: at('created_at').notNull().defaultNow(),
    archivedAt: at('archived_at'),
    /** Undone creation: the row stays for the journal, the object is gone. */
    discardedAt: at('discarded_at'),
  },
  (t) => [
    check('channel_kind_check', sql`${t.kind} in ('channel', 'dm')`),
    check('channel_mode_check', sql`${t.mode} in ('threads', 'chat')`),
    check('channel_shape_check', sql`(${t.kind} = 'channel' and ${t.name} is not null) or (${t.kind} = 'dm' and ${t.dmKey} is not null and ${t.isPrivate})`),
    uniqueIndex('channel_name').on(t.tenantId, t.name).where(sql`kind = 'channel' and discarded_at is null`),
    uniqueIndex('channel_dm').on(t.tenantId, t.dmKey).where(sql`kind = 'dm' and discarded_at is null`),
    uniqueIndex('channel_discussion').on(t.discussionId),
  ],
);

/** Who is in a channel (joined). A public channel is seen by more people than this (`shared.ts#channelAudience`). */
export const channelMember = s.table(
  'channel_member',
  {
    tenantId: tenant(),
    channelId: uuid('channel_id')
      .notNull()
      .references(() => channel.id),
    accountId: uuid('account_id').notNull(),
    addedBy: uuid('added_by').notNull(),
    joinedAt: at('joined_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.channelId, t.accountId] }), index('channel_member_account').on(t.tenantId, t.accountId)],
);

/** One person × one channel: where “New” starts and the unread counters (`messenger.read_state`, seen by that person only). */
export const readState = s.table(
  'read_state',
  {
    id: uuid().primaryKey(),
    tenantId: tenant(),
    channelId: uuid('channel_id')
      .notNull()
      .references(() => channel.id),
    accountId: uuid('account_id').notNull(),
    lastReadAt: at('last_read_at').notNull().defaultNow(),
    unreadTop: integer('unread_top').notNull().default(0),
    unreadAll: integer('unread_all').notNull().default(0),
    topics: jsonb().$type<Record<string, TopicUnread>>().notNull().default({}),
    createdAt: at('created_at').notNull().defaultNow(),
  },
  (t) => [uniqueIndex('read_state_person').on(t.channelId, t.accountId), check('read_state_counts_check', sql`${t.unreadTop} >= 0 and ${t.unreadAll} >= 0`)],
);

/** The title of a topic of a `threads` channel (`messenger.topic`, lazy; its root of visibility is the discussion). */
export const topicMeta = s.table(
  'topic_meta',
  {
    id: uuid().primaryKey(),
    tenantId: tenant(),
    channelId: uuid('channel_id')
      .notNull()
      .references(() => channel.id),
    messageId: uuid('message_id').notNull(),
    title: text().notNull().default(''),
    titledBy: uuid('titled_by').notNull(),
    /** The title is the AI's suggestion, accepted as it was (M2). */
    ai: boolean().notNull().default(false),
    createdAt: at('created_at').notNull().defaultNow(),
    discardedAt: at('discarded_at'),
  },
  (t) => [uniqueIndex('topic_meta_message').on(t.tenantId, t.messageId)],
);

/**
 * A decision (`messenger.decision`, ADR 0010; D26 — the messenger's until a second source, with a contract ready for the
 * core): what was decided, by whom, when, from which message, active or superseded by another. `number` is its `D-N`,
 * per space, never reused (an undone decision keeps its row). Its project is a relation of the graph
 * (`messenger.decision_project`), its source message — `core.related` from the message.
 */
export const decision = s.table(
  'decision',
  {
    id: uuid().primaryKey(),
    tenantId: tenant(),
    number: integer().notNull(),
    text: text().notNull(),
    decidedBy: jsonb('decided_by').$type<string[]>().notNull().default([]),
    decidedAt: at('decided_at').notNull().defaultNow(),
    status: text().$type<DecisionStatus>().notNull().default('active'),
    supersededBy: uuid('superseded_by'),
    supersedes: uuid(),
    sourceMessageId: uuid('source_message_id'),
    discussionId: uuid('discussion_id'),
    channelId: uuid('channel_id').references(() => channel.id),
    /** The project it belongs to — the module's record of its `messenger.decision_project` relation. */
    projectId: uuid('project_id'),
    createdBy: uuid('created_by').notNull(),
    createdAt: at('created_at').notNull().defaultNow(),
    /** Undone creation: the row (and its number) stays for the journal, the object is gone. */
    discardedAt: at('discarded_at'),
  },
  (t) => [
    uniqueIndex('decision_number').on(t.tenantId, t.number),
    index('decision_channel').on(t.tenantId, t.channelId),
    check('decision_status_check', sql`${t.status} in ('active', 'superseded')`),
    check('decision_superseded_check', sql`(${t.status} = 'superseded') = (${t.supersededBy} is not null)`),
  ],
);

/**
 * A person's status line (`messenger.status`, D30): text, emoji, until when (the job `status-expire` clears it then) and
 * whether it says they are away (out of office, M4).
 */
export const memberStatus = s.table(
  'member_status',
  {
    id: uuid().primaryKey(),
    tenantId: tenant(),
    accountId: uuid('account_id').notNull(),
    emoji: text().notNull().default(''),
    text: text().notNull().default(''),
    until: at('until'),
    away: boolean().notNull().default(false),
    updatedAt: at('updated_at').notNull().defaultNow(),
    discardedAt: at('discarded_at'),
  },
  (t) => [
    uniqueIndex('member_status_person').on(t.tenantId, t.accountId),
    index('member_status_until').on(t.until).where(sql`until is not null`),
  ],
);

/**
 * A forwarded message (M4, mod-messenger-ux «Сообщение — на канал в сайдбаре → переслать со ссылкой на оригинал»): the
 * new message of a channel (`message_id`, the core's) carries another one (`source_id`) by a link, never by a copy of its
 * text — who reads the forward sees the original only in their own rights (mod-messenger «Размещение ≠ доступ»). An object
 * of the graph (`messenger.forward`) seen through the channel's discussion, so a reader who cannot see the original still
 * learns it is a forward (“a message in a private channel”).
 */
export const forward = s.table(
  'forward',
  {
    id: uuid().primaryKey(),
    tenantId: tenant(),
    messageId: uuid('message_id').notNull(),
    channelId: uuid('channel_id')
      .notNull()
      .references(() => channel.id),
    sourceId: uuid('source_id').notNull(),
    /** The original's channel; null — a discussion that is not a channel (an object's). */
    sourceChannelId: uuid('source_channel_id'),
    createdBy: uuid('created_by').notNull(),
    createdAt: at('created_at').notNull().defaultNow(),
    discardedAt: at('discarded_at'),
  },
  (t) => [uniqueIndex('forward_message').on(t.messageId), index('forward_source').on(t.tenantId, t.sourceId)],
);

/**
 * One person's arrangement of the sidebar (`messenger.sidebar_pref`, seen by them only; prototype `sidebarSections`):
 * the Starred conversations in their order, and the order of their Channels (the ones not in it follow by name).
 */
export const sidebarPref = s.table(
  'sidebar_pref',
  {
    id: uuid().primaryKey(),
    tenantId: tenant(),
    accountId: uuid('account_id').notNull(),
    starred: jsonb().$type<string[]>().notNull().default([]),
    channelOrder: jsonb('channel_order').$type<string[]>().notNull().default([]),
    updatedAt: at('updated_at').notNull().defaultNow(),
    discardedAt: at('discarded_at'),
  },
  (t) => [uniqueIndex('sidebar_pref_person').on(t.tenantId, t.accountId)],
);


/**
 * Whom a message has told that it needs them (`domain/needs-you.ts`, M3): `question` — asked in a 1:1 DM or by name,
 * `thread` — a reply in their thread. One signal per message and person, whichever producer comes first (the event's
 * subscriber or the author's client naming people): an edit, a repeat or a second client never tells the same person twice,
 * and an item the person has dealt with does not come back. The producer's bookkeeping, not an object of the graph: the
 * item itself is the core's `core.inbox_item` (ADR 0018 §3); nothing here is shown to anyone.
 */
export const asked = s.table(
  'asked',
  {
    tenantId: tenant(),
    messageId: uuid('message_id').notNull(),
    accountId: uuid('account_id').notNull(),
    kind: text().$type<'question' | 'thread'>().notNull(),
    askedAt: at('asked_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.messageId, t.accountId] }), check('asked_kind_check', sql`${t.kind} in ('question', 'thread')`)],
);

/**
 * One person × the discussion of another module's object (`messenger.object_read`, seen by that person only; D31):
 * the Objects section of the sidebar. A row appears when the person wrote there, was mentioned there, or follows the object
 * (its assignee or a watcher — read from the object's snapshot, `data.assigneeId` / `data.watcherIds`, never from its
 * module); the server moves `unread` as the discussion's messages arrive, go and come back (`messenger.object.track`), the
 * person's client marks it read. The discussion is the core's (bound to the object, ADR 0009); nothing of it is copied here.
 */
export const objectRead = s.table(
  'object_read',
  {
    id: uuid().primaryKey(),
    tenantId: tenant(),
    discussionId: uuid('discussion_id').notNull(),
    subjectId: uuid('subject_id').notNull(),
    accountId: uuid('account_id').notNull(),
    /** Why it is theirs — the first reason: `author` (wrote there), `mention` (was mentioned), `follower` (assignee / watcher). */
    why: text().$type<ObjectWhy>().notNull(),
    /** Read up to here; null — never opened (every message counted since the row appeared is unread). */
    lastReadAt: at('last_read_at'),
    unread: integer().notNull().default(0),
    createdAt: at('created_at').notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('object_read_person').on(t.discussionId, t.accountId),
    index('object_read_account').on(t.tenantId, t.accountId),
    check('object_read_why_check', sql`${t.why} in ('author', 'mention', 'follower')`),
    check('object_read_unread_check', sql`${t.unread} >= 0`),
  ],
);
