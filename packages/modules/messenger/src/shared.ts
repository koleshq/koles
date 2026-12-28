/**
 * messenger — what the server and the browser share: entity types, snapshot shapes, command inputs and the pure rules
 * (names, audiences, unread counters). Plan  § M1, D25, D29–D31, D37, D41; ADR 0018 §2 (a channel
 * is a standalone discussion of this module: its audience is the discussion's audience), §8 (read state, modes, members and
 * a person's status are the messenger's).
 */
import { z } from 'zod';

export const CHANNEL = 'messenger.channel';
export const READ_STATE = 'messenger.read_state';
export const TOPIC = 'messenger.topic';
export const STATUS = 'messenger.status';
export const SIDEBAR_PREF = 'messenger.sidebar_pref';
/** A forwarded message (M4): the new message → its original, by a link (`ForwardData`). */
export const FORWARD = 'messenger.forward';
/** The graph's edge of a forward: the new message → the original (ADR 0018 §1; seen by whoever sees both). */
export const FORWARDED = 'messenger.forwarded';
/** A decision (ADR 0010, D26): a type of the messenger with a contract ready to move into the core when a second source appears. */
export const DECISION = 'messenger.decision';
/** A decision → the project it belongs to (ADR 0010 «область»; the project is another module's object — a relation, not an import). */
export const DECISION_PROJECT = 'messenger.decision_project';
/** One person × the discussion of another module's object (D31): the sidebar's Objects section (`ObjectReadData`). */
export const OBJECT_READ = 'messenger.object_read';

export type ChannelKind = 'channel' | 'dm';
export type ChannelMode = 'threads' | 'chat';

/** The `messenger.channel` snapshot. A DM (1:1 or a group) is a channel of kind `dm`: always private, always `chat`. */
export interface ChannelData {
  kind: ChannelKind;
  /** `general` (without `#`); null for a DM. */
  name: string | null;
  /** The line under the name. */
  topic: string;
  isPrivate: boolean;
  mode: ChannelMode;
  /** The core discussion that carries its messages (ADR 0009, 0018 §2). */
  discussionId: string;
  /** Who is in it (joined); sorted. A public channel is seen by everyone of the space but guests (D41), members or not. */
  memberIds: string[];
  createdBy: string;
  createdAt: string;
  archived: boolean;
}

/** Unread counters of one topic (a top-level message and its replies) for one person. */
export interface TopicUnread {
  /** Messages of the topic the person has not read. */
  n: number;
  /** Whether the topic's first message itself is among them (a new topic). */
  top: boolean;
  /** When the person last read this topic (what is older is read). */
  readAt?: string;
}

/**
 * The `messenger.read_state` snapshot — one person × one channel, seen by that person only. `lastReadAt` is where “New”
 * starts; the counters are kept by the server as messages arrive (the subscriber of `core.message.posted`).
 */
export interface ReadStateData {
  channelId: string;
  accountId: string;
  lastReadAt: string;
  /** Top-level messages by others since the mark (what a `chat` channel counts). */
  unreadTop: number;
  /** Every message by others since the mark, replies included (what a `threads` channel counts). */
  unreadAll: number;
  /** By topic (the first message's id). */
  topics: Record<string, TopicUnread>;
  createdAt: string;
}

/** The `messenger.topic` snapshot: the title of a topic of a `threads` channel. Lazy, root = the discussion. */
export interface TopicData {
  channelId: string;
  discussionId: string;
  messageId: string;
  title: string;
  titledBy: string;
  /** The title is the AI's suggestion, accepted by `titledBy` as it was (M2, mod-messenger-ux «AI предлагает его»). */
  ai: boolean;
  createdAt: string;
}

export type DecisionStatus = 'active' | 'superseded';

/**
 * The `messenger.decision` snapshot (ADR 0010 §1): what was decided, by whom, when, from what, and whether it still holds.
 * Its root of visibility (`aclRef`) is the discussion it was made in — a channel's, or an object's bound one (seen through
 * the object) — so a decision is seen by exactly the people who see the conversation it came from (ADR 0010 «Последствия»).
 * It links to its source message by `core.related {kind: 'source'}` (its card under the message); to the project — by
 * `messenger.decision_project`. The contract is the one a core `decision` would have (D26): nothing here is channel-only
 * but `channelId`, which a bound discussion leaves null.
 */
export interface DecisionData {
  /** 3 of `D-3` — per space, never reused (an undone decision keeps its number). */
  number: number;
  key: string;
  text: string;
  /** Who decided (one or several). */
  decidedBy: string[];
  decidedAt: string;
  status: DecisionStatus;
  /** The decision that replaced this one (status `superseded`). */
  supersededBy: string | null;
  /** The decision this one replaced, when it was recorded as its replacement. */
  supersedes: string | null;
  sourceMessageId: string | null;
  /** The discussion of the source message (a channel's, or an object's bound one). */
  discussionId: string | null;
  /** The channel it was made in — its log; null for a decision from an object's discussion. */
  channelId: string | null;
  /** The project whose log it is in (also the relation `messenger.decision_project` of the graph). */
  projectId: string | null;
  createdBy: string;
  createdAt: string;
}

/**
 * The `messenger.status` snapshot — a person's status line (“In a workshop”, “Out until Oct 3”) with an emoji and an end
 * (`until`: the job `status-expire` clears it then). `away` — out of office (M4): the line reads “Out until …” and the
 * person's avatar in feeds, DMs and the sidebar carries the mark.
 */
export interface StatusData {
  accountId: string;
  emoji: string;
  text: string;
  until: string | null;
  away: boolean;
  updatedAt: string;
}

/**
 * A forwarded message (M4) — the `messenger.forward` snapshot, seen through the channel it was forwarded to. It names the
 * original by id only: its text, author and channel are read in the reader's own rights (whoever cannot see the original
 * reads “a message in a private channel”, mod-messenger «Размещение ≠ доступ»).
 */
export interface ForwardData {
  /** The new message (the core's `core.message` in the channel's discussion). */
  messageId: string;
  channelId: string;
  /** The original (the first one when a forward is forwarded again). */
  sourceId: string;
  /** The original's channel; null — a discussion that is not a channel (a task's). */
  sourceChannelId: string | null;
  createdBy: string;
  createdAt: string;
}

/** The `messenger.sidebar_pref` snapshot — one person's arrangement of the sidebar (prototype `sidebarSections`). */
export interface SidebarPrefData {
  accountId: string;
  /** Starred channels and DMs, in their order. */
  starred: string[];
  /** The order of the Channels section (the ones not listed follow by name). */
  channelOrder: string[];
}

export const NAME_MAX = 80;
/** A voice message is at most this long: the recorder stops by itself and sends (M4). */
export const VOICE_MAX_MS = 5 * 60_000;
/** A voice message shorter than this is a slip, not a message: it is dropped. */
export const VOICE_MIN_MS = 700;
export const STATUS_TEXT_MAX = 100;
/** The default text of an away status. */
export const AWAY_TEXT = 'Out of office';
export const AWAY_EMOJI = '🌴';
export const DECISION_TEXT_MAX = 1000;
/** `D-3` in a text (a message, another decision): a link to that decision (`linkify`). */
export const DECISION_KEY = /\bD-\d{1,7}\b/g;
export const decisionKey = (n: number) => `D-${n}`;
export const TOPIC_TITLE_MAX = 200;
export const DM_MAX_PEOPLE = 9;
/** A topic map keeps at most this many topics per person × channel (the oldest go; the totals stay). */
export const TOPICS_KEPT = 200;

/** `# Product Team ` → `product-team`: lower case, spaces → hyphens, only letters, digits, `-` and `_`. */
export function normalizeName(raw: string): string {
  return raw
    .trim()
    .replace(/^#+/, '')
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^\p{L}\p{N}_-]/gu, '')
    .replace(/-{2,}/g, '-')
    .slice(0, NAME_MAX);
}

const name = z
  .string()
  .transform(normalizeName)
  .pipe(z.string().min(1, 'a channel needs a name').max(NAME_MAX));
const id = z.uuid();
const people = z.array(z.uuid()).max(500);

/** Why an object's discussion is in a person's Objects: they wrote there, were mentioned there, or follow the object. */
export type ObjectWhy = 'author' | 'mention' | 'follower';

/** The `messenger.object_read` snapshot (seen by `accountId` only). */
export interface ObjectReadData {
  discussionId: string;
  /** The object the discussion is bound to (a task, a cycle…) — shown only while the person sees it. */
  subjectId: string;
  accountId: string;
  why: ObjectWhy;
  /** null — never opened. */
  lastReadAt: string | null;
  /** Messages by others since `lastReadAt` (replies included). */
  unread: number;
  createdAt: string;
}

/** A message the object's discussion got (or lost) is unread for a person who has not read past it — never their own. */
export const objectUnread = (r: Pick<ObjectReadData, 'accountId' | 'lastReadAt'>, m: { authorId: string; createdAt: string }) =>
  m.authorId !== r.accountId && (r.lastReadAt === null || Date.parse(m.createdAt) > Date.parse(r.lastReadAt));

/**
 * Who follows an object, read from its snapshot without knowing its module (D31): the conventional fields `assigneeId` (one
 * person) and `watcherIds` (people) — the tasks module's `TaskData` has both; an object without them has no followers.
 */
const isUuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v);

export function followersOf(data: Record<string, unknown> | null | undefined): string[] {
  if (!data) return [];
  const out = new Set<string>();
  if (isUuid(data.assigneeId)) out.add(data.assigneeId);
  if (Array.isArray(data.watcherIds)) for (const w of data.watcherIds) if (isUuid(w)) out.add(w);
  return [...out];
}

export const inputs = {
  channelCreate: z.object({
    id: id.optional().describe('Client-generated id for optimistic UI'),
    discussionId: id.optional().describe('Client-generated id of its discussion'),
    name: name.describe('Channel name, e.g. “product” (lower case, hyphens)'),
    topic: z.string().max(250).optional().describe('What the channel is about'),
    isPrivate: z.boolean().optional().describe('Only its members see it'),
    mode: z.enum(['threads', 'chat']).optional().describe('threads (default): every post starts a topic; chat: a flat feed'),
    memberIds: people.optional().describe('People to add besides the creator (a private channel is seen by exactly them)'),
  }),
  channelUpdate: z.object({ id, name: name.optional(), topic: z.string().max(250).optional() }),
  channelId: z.object({ id }),
  setMode: z.object({ id, mode: z.enum(['threads', 'chat']) }),
  member: z.object({ id, accountId: id }),
  dmOpen: z.object({
    id: id.optional().describe('Client-generated id of the DM (used when it is new)'),
    discussionId: id.optional(),
    memberIds: z.array(id).min(1).max(DM_MAX_PEOPLE - 1).describe('The other people (1 = a 1:1 DM, more = a group)'),
  }),
  /** The inverse of a change for undo (ADR 0016 §4): the channel back to its earlier snapshot. */
  channelRevert: z.object({
    id,
    name: z.string().nullable(),
    topic: z.string(),
    isPrivate: z.boolean(),
    mode: z.enum(['threads', 'chat']),
    memberIds: z.array(id),
    archived: z.boolean(),
  }),
  readMark: z.object({ channelId: id, at: z.iso.datetime().optional().describe('Read up to this moment (default: now)') }),
  readTopic: z.object({ channelId: id, messageId: id }),
  readTrack: z.object({ kind: z.enum(['posted', 'deleted', 'restored']), messageId: id, discussionId: id, parentId: id.nullable(), authorId: id, createdAt: z.iso.datetime() }),
  readRevert: z.object({
    id,
    lastReadAt: z.string(),
    unreadTop: z.number().int().min(0),
    unreadAll: z.number().int().min(0),
    topics: z.record(z.string(), z.object({ n: z.number().int().min(0), top: z.boolean(), readAt: z.string().optional() })),
  }),
  objectTrack: z.object({
    kind: z.enum(['posted', 'edited', 'deleted', 'restored']),
    messageId: id,
    discussionId: id,
    subjectId: id,
    authorId: id,
    /** posted — whom it mentions; edited — whom it newly mentions. */
    mentions: z.array(id).max(50),
    createdAt: z.iso.datetime(),
  }),
  objectRead: z.object({ discussionId: id }),
  objectRevert: z.object({ id, lastReadAt: z.string().nullable(), unread: z.number().int().min(0) }),
  topicSetTitle: z.object({
    id: id.optional(),
    channelId: id,
    messageId: id,
    title: z.string().max(TOPIC_TITLE_MAX),
    ai: z.boolean().optional().describe('The title is the AI’s suggestion, accepted as it was'),
  }),
  topicRevert: z.object({ id, title: z.string().max(TOPIC_TITLE_MAX), ai: z.boolean().optional() }),
  decisionRecord: z.object({
    id: id.optional().describe('Client-generated id'),
    text: z.string().trim().min(1, 'say what was decided').max(DECISION_TEXT_MAX).describe('What was decided, one sentence'),
    decidedBy: z.array(id).min(1).max(20).optional().describe('Who decided (default: you)'),
    decidedAt: z.iso.datetime({ offset: true }).optional().describe('When it was decided (default: the source message’s time, else now)'),
    sourceMessageId: id.optional().describe('The message it was decided in'),
    channelId: id.optional().describe('The channel it was decided in (taken from the source message when given)'),
    projectId: id.nullish().describe('The project it belongs to (its decision log)'),
    supersedes: id.optional().describe('An active decision this one replaces'),
  }),
  decisionUpdate: z.object({
    id,
    text: z.string().trim().min(1).max(DECISION_TEXT_MAX).optional(),
    decidedBy: z.array(id).min(1).max(20).optional(),
    projectId: id.nullish().describe('The project it belongs to; null — none'),
  }),
  decisionSupersede: z.object({ id: id.describe('The decision that no longer holds'), byId: id.describe('The decision that replaces it') }),
  /** The inverse of a change for undo (ADR 0016 §4): the decision back to its earlier snapshot. */
  decisionRevert: z.object({
    id,
    text: z.string().max(DECISION_TEXT_MAX),
    decidedBy: z.array(id),
    decidedAt: z.string(),
    status: z.enum(['active', 'superseded']),
    supersededBy: id.nullable(),
    projectId: id.nullable().optional(),
  }),
  statusSet: z.object({
    id: id.optional(),
    emoji: z.string().max(16).optional(),
    text: z.string().max(STATUS_TEXT_MAX).describe('The status line; empty (and not away) clears it'),
    until: z.iso.datetime({ offset: true }).nullable().optional().describe('When it clears by itself (default: never)'),
    away: z.boolean().optional().describe('Out of office: the line reads “Out until …”'),
  }),
  forward: z.object({
    id: id.optional().describe('Client-generated id of the new message'),
    forwardId: id.optional().describe('Client-generated id of the forward'),
    sourceId: id.describe('The message to forward'),
    channelId: id.describe('The channel or DM to forward it to'),
    note: z.string().max(10_000).optional().describe('A line of your own above it'),
  }),
  sidebarArrange: z.object({
    id: id.optional().describe('Client-generated id of the arrangement (used when it is new)'),
    starred: z.array(id).max(500).optional().describe('Starred channels and DMs, in their order'),
    channelOrder: z.array(id).max(500).optional().describe('The order of the Channels section'),
  }),
  statusRevert: z.object({
    id,
    emoji: z.string().max(16),
    text: z.string().max(STATUS_TEXT_MAX),
    until: z.string().nullable(),
    away: z.boolean().optional(),
    updatedAt: z.string().optional(),
  }),
  none: z.object({}),
};

/** `a,b,c` of the sorted people of a DM — one DM per set of people. */
export const dmKey = (ids: readonly string[]) => [...new Set(ids)].toSorted().join(',');

const sorted = (ids: Iterable<string>) => [...new Set(ids)].toSorted();

/**
 * Who sees a channel (D41, ADR 0019 §3): a private channel or a DM — exactly its members; a public one — every member of the
 * space who is not a guest (`members`: the core's members marker `AUDIENCE_MEMBERS`, read against the role on every read) and
 * its members (a guest added to it, a member made a guest who stays in it).
 */
export function channelAudience(c: { kind: ChannelKind; isPrivate: boolean; memberIds: readonly string[] }, members: string): string[] {
  return c.kind === 'dm' || c.isPrivate ? sorted(c.memberIds) : sorted([members, ...c.memberIds]);
}

/** The count a channel shows in the sidebar: top-level messages in `chat` (and a DM), every message in `threads`. */
export function unreadOf(mode: ChannelMode, r: Pick<ReadStateData, 'unreadTop' | 'unreadAll'> | undefined): number {
  if (!r) return 0;
  return mode === 'threads' ? r.unreadAll : r.unreadTop;
}

type Counters = Pick<ReadStateData, 'lastReadAt' | 'unreadTop' | 'unreadAll' | 'topics'>;
/** A message of the channel as the counters see it (the `core.message.*` event: ids and times, no text). */
export interface Counted {
  id: string;
  parentId: string | null;
  createdAt: string;
}

const after = (a: string, b: string | undefined) => !b || Date.parse(a) > Date.parse(b);

/** Whether a message by someone else is unread for this reader: newer than the channel's mark and its topic's reading. */
export function isUnread(r: Counters, m: Counted): boolean {
  return after(m.createdAt, r.lastReadAt) && after(m.createdAt, r.topics[m.parentId ?? m.id]?.readAt);
}

/** The map is bounded: the topics that went unread longest ago leave it (their messages stay in the totals). */
function bounded(topics: ReadStateData['topics']) {
  const keys = Object.keys(topics);
  for (const k of keys.slice(0, Math.max(0, keys.length - TOPICS_KEPT))) delete topics[k];
  return topics;
}

/**
 * A message by someone else arrived (or came back from deletion — `by: 1`) or went (`by: -1`): the counters of one reader
 * move, if it is one they have not read (pure — the server and the tests share it). null — nothing changes.
 */
export function countMessage(r: Counters, m: Counted, by: 1 | -1 = 1) {
  if (!isUnread(r, m)) return null;
  const key = m.parentId ?? m.id;
  const topics = { ...r.topics };
  const t = topics[key];
  const top = !m.parentId;
  if (by > 0) topics[key] = { ...t, n: (t?.n ?? 0) + 1, top: top || (t?.top ?? false) };
  else if (t) topics[key] = { ...t, n: Math.max(0, t.n - 1), top: top ? false : t.top };
  return { unreadTop: Math.max(0, r.unreadTop + (top ? by : 0)), unreadAll: Math.max(0, r.unreadAll + by), topics: bounded(topics) };
}

/** A topic was read (now): its messages leave the counters, and what is older than now stays read. */
export function readTopicCounts(r: Pick<ReadStateData, 'unreadTop' | 'unreadAll' | 'topics'>, messageId: string, now: string) {
  const t = r.topics[messageId];
  const topics = { ...r.topics, [messageId]: { n: 0, top: false, readAt: now } };
  return { unreadTop: Math.max(0, r.unreadTop - (t?.top ? 1 : 0)), unreadAll: Math.max(0, r.unreadAll - (t?.n ?? 0)), topics: bounded(topics) };
}

/* ------------------------------------------------------------------ status (M4, D30) */

/** Whether a status says anything (a cleared one is text '', no emoji, not away). */
export const hasStatus = (s: Pick<StatusData, 'text' | 'emoji' | 'away'> | null | undefined) => !!s && (!!s.text || !!s.emoji || s.away);

/** A status whose end has come: the job clears it, and a client does not show it meanwhile. */
export const statusExpired = (s: Pick<StatusData, 'until'>, now: number) => !!s.until && Date.parse(s.until) <= now;

/**
 * `Oct 3` (a whole day: it ends at midnight or at the day's last minute), `Oct 3, 2:30 PM`, or just `2:30 PM` within the next
 * 20 hours — in the reader's time zone.
 */
export function untilLabel(until: string, now: number, timeZone?: string): string {
  const d = new Date(until);
  const opts: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric', ...(timeZone ? { timeZone } : {}) };
  const parts = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: 'numeric', hourCycle: 'h23', ...(timeZone ? { timeZone } : {}) }).formatToParts(d);
  const hm = `${parts.find((p) => p.type === 'hour')?.value}:${parts.find((p) => p.type === 'minute')?.value}`;
  const wholeDay = hm === '00:00' || hm === '23:59';
  const soon = d.getTime() - now < 20 * 3_600_000;
  const date = new Intl.DateTimeFormat('en-US', opts).format(d);
  if (wholeDay && !soon) return date;
  const time = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', ...(timeZone ? { timeZone } : {}) }).format(d);
  return soon ? time : `${date}, ${time}`;
}

/**
 * The line a status reads as (prototype `Person.status`, mod-messenger-ux «статус»): away — “Out until Oct 3” (its own text
 * after it when it is not the default), otherwise the text with “until …”. Empty — nothing to show.
 */
export function statusLine(s: Pick<StatusData, 'text' | 'until' | 'away'>, now: number, timeZone?: string): string {
  const until = s.until ? untilLabel(s.until, now, timeZone) : null;
  if (s.away) {
    const head = until ? `Out until ${until}` : 'Out of office';
    return s.text && s.text !== AWAY_TEXT ? `${head} · ${s.text}` : head;
  }
  if (!s.text) return '';
  return until ? `${s.text} · until ${until}` : s.text;
}
