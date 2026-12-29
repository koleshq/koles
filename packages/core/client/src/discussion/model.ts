/**
 * The discussion's model on the client (ADR 0018 §2): what a `core.message` / `core.discussion` snapshot holds, which slice
 * of the graph a feed reads, how messages group, which people may be mentioned, and how a quote is written into a body.
 * Pure functions — the React parts (`feed`, `message-row`, `composer`, …) and the predictors build on them.
 */
import { AUDIENCE_MEMBERS, type ClientEntity, type PageQuery } from '../store.ts';

export const MESSAGE_TYPE = 'core.message';
export const DISCUSSION_TYPE = 'core.discussion';
/** ADR 0018 §2: a body is at most 10 000 characters (the server re-checks). */
export const BODY_MAX = 10_000;
/** Consecutive messages of one author within this window share one header (the prototype's rule). */
export const GROUP_MS = 5 * 60_000;
/** The reactions offered in one click (the prototype's quick set). */
export const QUICK_REACTIONS = ['👍', '✅', '👀', '🙌', '😄', '🙏'] as const;
export const EDIT_TITLE_MAX = 80;

/** The `core.message` snapshot (mirrors the kernel's `messageSnapshot`); a deleted message has only `deleted` and ids. */
export interface MessageData {
  discussionId: string | null;
  subjectId: string | null;
  parentId: string | null;
  authorId: string;
  /** Set when the author has no account here (ADR 0027): an incoming webhook, a person or an application of an import. */
  authorName?: string | null;
  createdAt: string;
  body: string;
  mentions?: string[];
  reactions?: Record<string, string[]>;
  editedAt?: string | null;
  rev?: number;
  source?: string;
  replyCount?: number;
  lastReplyAt?: string | null;
  parentModule?: string;
  deleted?: boolean;
}

/** The `core.discussion` snapshot. `audience` is set for a standalone discussion (null = the whole space). */
export interface DiscussionData {
  subjectId: string | null;
  subjectType: string | null;
  ownerModule: string | null;
  title: string;
  messageCount: number;
  lastMessageAt: string | null;
  createdBy: string;
  createdAt: string;
  audience?: string[] | null;
  parentModule?: string;
  /** Read-only (ADR 0019 §2): read as before; no new message, edit or reaction. */
  readOnly?: boolean;
}

export type MessageEntity = ClientEntity & { data: MessageData };
export type DiscussionEntity = ClientEntity & { data: DiscussionData };

/** A message as the slots see it (`messageActions`): the snapshot's fields plus the id. */
export interface DiscussionMessage extends MessageData {
  id: string;
}

export const messageOf = (e: MessageEntity): DiscussionMessage => ({ ...e.data, id: e.id });

/**
 * Which discussion a feed shows: a discussion by id, or the one bound to an object (`subjectId`; it may not exist yet — the
 * first message creates it).
 */
export interface DiscussionRef {
  discussionId?: string;
  subjectId?: string;
}

/** The key of a discussion for drafts and per-discussion state. */
export const discussionKey = (r: DiscussionRef) => (r.discussionId ? r.discussionId : `subject:${r.subjectId ?? ''}`);

/**
 * The root of visibility the messages of a discussion hang on (ADR 0018 §1–2): a standalone discussion is its own root; a
 * bound one is seen through its object — and through that object's root, when it has one.
 */
export function rootOf(r: DiscussionRef, discussion: ClientEntity | undefined, subject: ClientEntity | undefined): string | null {
  if (discussion) return discussion.aclRef ?? discussion.id;
  if (r.subjectId) return subject?.aclRef ?? r.subjectId;
  return null;
}

/** The page query of a feed: every message under the root (replies too — the feed shows the top level). */
export const feedQuery = (root: string): PageQuery => ({ type: MESSAGE_TYPE, aclRef: root });
/** The page query of a thread: the replies of one message. */
export const threadQuery = (rootMessageId: string): PageQuery => ({ type: MESSAGE_TYPE, parent: rootMessageId });

/** Does a message of the root's slice belong to this discussion? (A root may hold several bound discussions' messages.) */
export function belongs(r: DiscussionRef, e: ClientEntity): boolean {
  const d = e.data as Partial<MessageData>;
  if (e.type !== MESSAGE_TYPE || d.deleted) return false;
  return r.discussionId ? d.discussionId === r.discussionId || (!d.discussionId && !!r.subjectId && d.subjectId === r.subjectId) : d.subjectId === r.subjectId;
}

/** Oldest first by (createdAt, id) — the order a feed reads top to bottom. */
export function chronological<T extends ClientEntity>(xs: readonly T[]): T[] {
  return xs.toSorted((a, b) => {
    const x = (a.data as Partial<MessageData>).createdAt ?? '';
    const y = (b.data as Partial<MessageData>).createdAt ?? '';
    return x < y ? -1 : x > y ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

const dayStart = (t: number) => {
  const d = new Date(t);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
};

/** Same local calendar day. */
export const sameDay = (a: string, b: string) => dayStart(Date.parse(a)) === dayStart(Date.parse(b));

/** Does `m` continue `prev`'s group (no header of its own)? Same author, same day, within `GROUP_MS`. */
export function continuesGroup(prev: MessageData | undefined, m: MessageData): boolean {
  if (!prev || prev.authorId !== m.authorId || (prev.authorName ?? null) !== (m.authorName ?? null) || !sameDay(prev.createdAt, m.createdAt)) return false;
  const gap = Date.parse(m.createdAt) - Date.parse(prev.createdAt);
  return gap >= 0 && gap <= GROUP_MS;
}

const DAY = 86_400_000;
/** The label of a day divider: Today, Yesterday, a weekday within the week, else “Mon, Sep 21” (and the year when not this one). */
export function dayLabel(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  const today = dayStart(now);
  const d = new Date(t);
  if (t >= today) return 'Today';
  if (t >= today - DAY) return 'Yesterday';
  if (t >= today - 6 * DAY) return d.toLocaleDateString('en-US', { weekday: 'long' });
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) });
}

export const timeLabel = (iso: string) => new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });

/** One line of a text, markup and quotes stripped, cut to `n` characters. */
export function excerpt(body: string, n = EDIT_TITLE_MAX): string {
  const s = body
    .split('\n')
    .filter((l) => !l.startsWith('>'))
    .join(' ')
    .replace(/[*_~`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

/* ------------------------------------------------------------------ people and mentions */

export interface Person {
  id: string;
  name: string;
  /** Their role in the space: the members marker of an audience admits everyone but a guest (ADR 0019 §1). */
  role?: string;
}

/**
 * Who may be mentioned here: members of the space who see the discussion — its audience when it has one (a standalone
 * discussion), everyone otherwise; the author is left out. The server keeps only those who see it at the moment of writing
 * (ADR 0018 §2), so for a discussion bound to an object this list is the space and the server narrows it.
 */
export function mentionable(members: readonly Person[], audience: readonly string[] | null | undefined, selfId: string): Person[] {
  const inAudience = audience ? new Set(audience) : null;
  const marked = !!inAudience?.has(AUDIENCE_MEMBERS);
  return members.filter((p) => p.id !== selfId && (!inAudience || inAudience.has(p.id) || (marked && p.role !== undefined && p.role !== 'guest')));
}

/** Candidates for `@query`: names starting with it first, then any word, then anywhere; at most `limit`. */
export function mentionMatches(people: readonly Person[], query: string, limit = 6): Person[] {
  const q = query.toLowerCase();
  const rank = (p: Person) => {
    const n = p.name.toLowerCase();
    if (n.startsWith(q)) return 0;
    if (n.split(/\s+/).some((w) => w.startsWith(q))) return 1;
    return n.includes(q) ? 2 : 3;
  };
  return people
    .map((p) => ({ p, r: rank(p) }))
    .filter((x) => x.r < 3)
    .toSorted((a, b) => a.r - b.r || a.p.name.localeCompare(b.p.name))
    .slice(0, limit)
    .map((x) => x.p);
}

/** The `@query` being typed right before the caret, if any (after the start of the text or a space). */
export function mentionQuery(textBeforeCaret: string): string | null {
  const m = /(?:^|\s)@([^\s@]{0,30})$/.exec(textBeforeCaret);
  return m ? m[1]! : null;
}

/**
 * A picked mention: the `@query` right before the caret becomes `@Name ` (the rest of the text kept), and the caret goes
 * right after it. The name is inserted literally (a `$1` in a name is text, not a replacement pattern).
 */
export function insertMention(text: string, caret: number, name: string): { text: string; caret: number } {
  const before = text.slice(0, caret).replace(/@([^\s@]{0,30})$/, () => `@${name} `);
  return { text: before + text.slice(caret), caret: before.length };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Ids of the people whose `@Name` is in the text — the message's `mentions` (the server keeps those who see it). */
export function mentionsIn(text: string, people: readonly Person[]): string[] {
  const out: string[] = [];
  for (const p of people.toSorted((a, b) => b.name.length - a.name.length)) {
    if (new RegExp(`(^|[^\\w@])@${escapeRe(p.name)}(?![\\w])`, 'u').test(text) && !out.includes(p.id)) out.push(p.id);
  }
  return out;
}

/* ------------------------------------------------------------------ quotes */

/** What a draft quotes: the message, its author and text at the time. */
export interface QuoteRef {
  id: string;
  authorId: string;
  authorName?: string | null;
  body: string;
}

/** The quote as it goes into the body: a block `> **Name**` + the quoted text (its own quotes dropped), then the reply. */
export function withQuote(quote: QuoteRef | null | undefined, authorName: string, text: string): string {
  if (!quote) return text;
  const lines = quote.body
    .split('\n')
    .filter((l) => !l.startsWith('>'))
    .join('\n')
    .trim()
    .split('\n')
    .slice(0, 6);
  const block = [`> **${authorName.replace(/\*/g, '')}**`, ...lines.map((l) => `> ${l}`)].join('\n');
  return text ? `${block}\n\n${text}` : block;
}

/** The relation that says “this message quotes that one” (`core.related` with `meta.kind = 'quote'`). */
export const QUOTE_META = { kind: 'quote' } as const;

/** The drag type of a message (drag a message onto a composer to quote it — D39); the payload is a `QuoteRef` as JSON. */
export const MESSAGE_DRAG_TYPE = 'application/x-koles-message';
