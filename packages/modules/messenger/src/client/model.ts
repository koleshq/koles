/**
 * messenger — the browser's model: channels and read states from the sync store, the routes of the module's screen
 * (`/m/messenger/…`, read through `useModulePath`), names, unread counts and the order of the sidebar. Pure functions are
 * exported for tests.
 */
import { useEffect, useMemo, useState } from 'react';
import { useEntities, useMe, type ClientEntity, type Me } from '@koles/client';
import { CHANNEL, FORWARD, READ_STATE, SIDEBAR_PREF, STATUS, hasStatus, statusExpired, unreadOf, type ChannelData, type ForwardData, type ReadStateData, type SidebarPrefData, type StatusData } from '../shared.ts';
import { dataOf } from './snapshot.ts';
import { snap } from './snapshot.ts';

export interface Channel extends ChannelData {
  id: string;
  /** The discussion's `lastMessageAt` when known (DMs sort by it). */
  lastMessageAt: string | null;
  read: (ReadStateData & { id: string }) | null;
  /** What the sidebar counts (by mode): 0 when nothing new. */
  unread: number;
  /** The actor is in it (joined). */
  mine: boolean;
}

export type Route =
  | { kind: 'home' }
  | { kind: 'channel'; id: string }
  | { kind: 'topic'; id: string; rootId: string }
  | { kind: 'browse' }
  | { kind: 'decisions' }
  | { kind: 'go'; id: string }
  | { kind: 'object'; id: string }
  | { kind: 'unknown'; path: string };

/**
 * `c/<id>` · `c/<id>/t/<messageId>` · `browse` · `decisions` (the log: `?channel=` / `?project=` — its scope, `?d=` — a
 * decision to bring into view) · `go/<any id>` (an object to open — channel, discussion, message, decision) · `o/<discussionId>`
 * (the discussion of another module's object — a task's, a cycle's: the Objects section, D31).
 */
export function route(segments: readonly string[]): Route {
  const [a, b, c, d] = segments;
  if (!a) return { kind: 'home' };
  if (a === 'c' && b && !c) return { kind: 'channel', id: b };
  if (a === 'c' && b && c === 't' && d) return { kind: 'topic', id: b, rootId: d };
  if (a === 'browse' && !b) return { kind: 'browse' };
  if (a === 'decisions' && !b) return { kind: 'decisions' };
  if (a === 'go' && b) return { kind: 'go', id: b };
  if (a === 'o' && b && !c) return { kind: 'object', id: b };
  return { kind: 'unknown', path: segments.join('/') };
}

/** The address of an object's discussion (the Objects section, D31). */
export const objectPath = (discussionId: string) => `o/${discussionId}`;
/** A channel's address; `m` — a message to scroll to and flash (a search hit, an inbox item). */
export const channelPath = (id: string, m?: string) => `c/${id}${m ? `?m=${m}` : ''}`;
export const topicPath = (id: string, rootId: string, m?: string) => `c/${id}/t/${rootId}${m ? `?m=${m}` : ''}`;
/** The decision log: of a channel, of a project, or every decision the person sees; `d` — one to bring into view. */
export const decisionsPath = (scope: { channel?: string | null; project?: string | null; d?: string | null } = {}) => {
  const q = new URLSearchParams();
  if (scope.channel) q.set('channel', scope.channel);
  if (scope.project) q.set('project', scope.project);
  if (scope.d) q.set('d', scope.d);
  const s = q.toString();
  return `decisions${s ? `?${s}` : ''}`;
};

/** Channels the store holds (the ones the person sees), with their read state and unread count. */
export function channelsOf(entities: readonly ClientEntity[], reads: readonly ClientEntity[], discussions: ReadonlyMap<string, ClientEntity>, me: string): Channel[] {
  const byChannel = new Map(reads.map((r) => [dataOf<ReadStateData>(r).channelId, { ...dataOf<ReadStateData>(r), id: r.id }]));
  return entities.map((e) => {
    const d = dataOf<ChannelData>(e);
    const read = byChannel.get(e.id) ?? null;
    const mine = d.memberIds.includes(me);
    const disc = discussions.get(d.discussionId)?.data as { lastMessageAt?: string | null } | undefined;
    return { ...d, id: e.id, lastMessageAt: disc?.lastMessageAt ?? null, read, mine, unread: mine && !d.archived ? unreadOf(d.kind === 'dm' ? 'chat' : d.mode, read ?? undefined) : 0 };
  });
}

type People = Pick<Me, 'members' | 'account'>;
const nameOf = (people: People, id: string) => people.members.find((m) => m.id === id)?.name || people.members.find((m) => m.id === id)?.email || 'Former member';

/** `#product`; a DM — the other people (`Maria`, `Maria, Bob`); a DM with oneself only — the person. */
export function channelName(c: Pick<ChannelData, 'kind' | 'name' | 'memberIds'>, people: People): string {
  if (c.kind === 'channel') return `#${c.name}`;
  const others = c.memberIds.filter((x) => x !== people.account.id);
  return (others.length ? others : c.memberIds).map((id) => nameOf(people, id)).join(', ');
}

/** One person's arrangement of the sidebar (empty — the default: nothing starred, channels by name). */
export type Arrangement = Pick<SidebarPrefData, 'starred' | 'channelOrder'>;
export const NO_ARRANGEMENT: Arrangement = { starred: [], channelOrder: [] };

/**
 * The sidebar's order (prototype `sidebarSections`): Starred — in the person's order; Channels — the ones they ordered, then
 * the rest by name; DMs by their last message (newest first). Archived ones and the ones I am not in are out.
 */
export function sidebarOrder(list: readonly Channel[], a: Arrangement = NO_ARRANGEMENT) {
  const live = list.filter((c) => c.mine && !(c.kind === 'channel' && c.archived));
  const byId = new Map(live.map((c) => [c.id, c]));
  const starred = a.starred.flatMap((id) => byId.get(id) ?? []);
  const isStarred = new Set(starred.map((c) => c.id));
  const rank = new Map(a.channelOrder.map((id, i) => [id, i]));
  const channels = live
    .filter((c) => c.kind === 'channel' && !isStarred.has(c.id))
    .toSorted((x, y) => (rank.get(x.id) ?? Infinity) - (rank.get(y.id) ?? Infinity) || (x.name ?? '').localeCompare(y.name ?? ''));
  const dms = live.filter((c) => c.kind === 'dm' && !isStarred.has(c.id)).toSorted((x, y) => (y.lastMessageAt ?? y.createdAt).localeCompare(x.lastMessageAt ?? x.createdAt));
  return { starred, channels, dms };
}

/** `id` moved before `before` (null — to the end) in a list of ids. */
export function moveBefore(ids: readonly string[], id: string, before: string | null): string[] {
  const rest = ids.filter((x) => x !== id);
  const at = before === null ? rest.length : rest.indexOf(before);
  return [...rest.slice(0, at < 0 ? rest.length : at), id, ...rest.slice(at < 0 ? rest.length : at)];
}

/** My arrangement of the sidebar and its entity id (none yet — null). */
export function useArrangement(): { id: string | null; arrangement: Arrangement } {
  const list = useEntities<SidebarPrefData>(SIDEBAR_PREF).map((e) => snap(e)); // complete (K6)
  const me = useMe();
  return useMemo(() => {
    const mine = list.find((e) => e.data.accountId === me.account.id);
    return mine ? { id: mine.id, arrangement: { starred: mine.data.starred, channelOrder: mine.data.channelOrder } } : { id: null, arrangement: NO_ARRANGEMENT };
  }, [list, me.account.id]);
}

/** What the rail's Messages item counts: every unread of the channels and DMs the person is in. */
export const totalUnread = (list: readonly Channel[]) => list.reduce((n, c) => n + c.unread, 0);

export function useChannels() {
  const me = useMe();
  const entities = useEntities(CHANNEL);
  const reads = useEntities(READ_STATE);
  const discussions = useEntities('core.discussion');
  return useMemo(() => {
    const byDiscussionEntity = new Map(discussions.map((d) => [d.id, d]));
    const all = channelsOf(entities, reads, byDiscussionEntity, me.account.id);
    const byId = new Map(all.map((c) => [c.id, c]));
    const byDiscussion = new Map(all.map((c) => [c.discussionId, c]));
    return { all, byId, byDiscussion };
  }, [entities, reads, discussions, me.account.id]);
}

/** People's status lines that say something now, by account (one whose end has come waits for the job — not shown). */
export function statusesOf(list: ReadonlyArray<{ data: StatusData }>, now: number): Map<string, StatusData> {
  return new Map(list.filter((s) => hasStatus(s.data) && !statusExpired(s.data, now)).map((s) => [s.data.accountId, s.data]));
}

/** The statuses shown now and the minute they were read at (the “until” labels count from it). */
export interface StatusBook {
  map: ReadonlyMap<string, StatusData>;
  at: number;
}

/**
 * The statuses shown now — one identity while they stay the same (the store changes all the time; a feed's rows that draw
 * a status mark must not re-render with it).
 */
export function useStatusBook(): StatusBook {
  const raw = useEntities<StatusData>(STATUS);
  const list = useMemo(() => raw.map((e) => snap(e)), [raw]); // complete (K6)
  const minute = useMinute();
  const map = useMemo(() => statusesOf(list, minute), [list, minute]);
  const key = [...map.values()].map((x) => `${x.accountId}@${x.updatedAt}`).join('|');
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `key`: the same statuses keep the same book
  return useMemo(() => ({ map, at: minute }), [key]);
}

export function useStatuses(): ReadonlyMap<string, StatusData> {
  return useStatusBook().map;
}

/** The time, moving once a minute (statuses end, a DM shows the other person's local time). */
export function useMinute(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 60_000 - (Date.now() % 60_000) || 60_000);
    return () => window.clearInterval(id);
  }, [now]);
  return now;
}

/** Forwards by the message that carries them (M4) — one identity while they stay the same (see `useStatusBook`). */
export function useForwards(): ReadonlyMap<string, ForwardData & { id: string }> {
  const list = useEntities<ForwardData>(FORWARD).map((e) => snap(e)); // complete (K6)
  const key = list.map((f) => f.id).join('|');
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `key`: a forward never changes once made
  return useMemo(() => new Map(list.map((f) => [f.data.messageId, { ...f.data, id: f.id }])), [key]);
}

/** `2:30 PM` in a time zone — null for an unknown zone. */
export function timeIn(zone: string, now: number): string | null {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', minute: '2-digit' }).format(now);
  } catch {
    return null;
  }
}

/** Seconds a reader stays at the end of a feed before the channel counts as read (the prototype's rule). */
export const READ_DWELL_MS = 4000;

/** The first top-level message after the mark that someone else wrote — where “New” goes; -1 when none. */
export function firstUnreadIndex(top: ReadonlyArray<{ data: { createdAt: string; authorId: string } }>, since: string | null, me: string): number {
  if (!since) return -1;
  const t = Date.parse(since);
  return top.findIndex((m) => Date.parse(m.data.createdAt) > t && m.data.authorId !== me);
}

/** A topic's last activity: its newest reply, else itself. */
export const lastActivity = (m: { data: { createdAt: string; lastReplyAt?: string | null } }) => (m.data.lastReplyAt && m.data.lastReplyAt > m.data.createdAt ? m.data.lastReplyAt : m.data.createdAt);

/** The mode switch's preview (prototype `i18n/en.ts` mode.toChat / toThreads): what changes in sending and notifications. */
export const MODE_PREVIEW = {
  chat: ['Existing topics stay as threads on their first message.', 'New messages go straight into the feed — no title.', 'Notifications: unchanged — only @mentions and threads you’re in.'],
  threads: ['Every message you post starts a topic (a title is optional).', 'Existing threads become topics; loose messages become topics of their own.', 'Notifications: unchanged — only @mentions and topics you’re in.'],
} as const;
export const MODE_TEXT = {
  threads: { title: 'Threads', desc: 'Every post is a topic. Replies stay inside the topic; the channel shows a list of topics.' },
  chat: { title: 'Chat', desc: 'A flat feed. Threads are optional and open on the right.' },
} as const;
