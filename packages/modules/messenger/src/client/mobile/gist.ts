/**
 * The phone's Chats in two tiers with a gist (MB2, plan § MB2, § 1.4; prototype `mobile/gist.ts` — behaviour, not
 * code; [[mod-messenger-ux]] «Mobile»): **Moving** — a conversation with something new for me (unread, a question or a
 * mention waiting on me, a new decision / topic / task / proposal), newest activity first, with a second line saying what
 * is new; **Quiet** — the rest, one line each (the last message, when the store holds it), empty ones last.
 *
 * Deterministic by construction: every fact is a count or a title read from the graph the store holds — the read state's
 * per-topic counters, decisions, `core.related {kind: 'source'}` relations (a task made from a message here), the quiet
 * extraction trigger (`domain/suggest.ts#looksLike`, a regular expression) over the messages the store holds, the inbox's
 * open items. No model is asked, no request is made, no clock is read: one state of the graph → one text, whatever order
 * its pieces come in (ties are broken by id). Pure — the screen (`chats.tsx`) gathers the input from the store; tests:
 * `test/mobile-gist.test.ts`.
 */
import type { IconName } from '@koles/client';
import { looksLike } from '../../domain/suggest.ts';
import type { ChannelMode, ReadStateData } from '../../shared.ts';

/* ------------------------------------------------------------------ input: what the store holds */

export interface GistChannel {
  id: string;
  kind: 'channel' | 'dm';
  /** `#general` or the DM's people — as the sidebar names it. */
  title: string;
  mode: ChannelMode;
  isPrivate: boolean;
  memberIds: readonly string[];
  discussionId: string;
  createdAt: string;
  /** What the sidebar counts (by mode). */
  unread: number;
  read: Pick<ReadStateData, 'lastReadAt' | 'topics'> | null;
}

/** An object's discussion that is mine (the sidebar's Objects, D31). */
export interface GistObject {
  discussionId: string;
  subjectId: string;
  /** ` Plan the launch`. */
  title: string;
  /** The module's icon (its glyph on the row). */
  icon: IconName;
  unread: number;
  lastReadAt: string | null;
  createdAt: string;
}

export interface GistMessage {
  id: string;
  discussionId: string | null;
  parentId: string | null;
  authorId: string;
  /** Of a message whose author has no account here. */
  authorName?: string | null;
  body: string;
  createdAt: string;
  deleted?: boolean;
}

export interface GistDecision {
  id: string;
  text: string;
  status: 'active' | 'superseded';
  channelId: string | null;
  discussionId: string | null;
  createdBy: string;
  createdAt: string;
}

/** An object made from a message (`core.related {kind: 'source'}` object → message), with its short name (a task's key). */
export interface GistSource {
  objectId: string;
  messageId: string;
  /** `WEB-12`, else the object's title. */
  label: string;
  /** A decision has its own fact (`decided`). */
  decision: boolean;
  createdBy: string;
  createdAt: string;
}

/** An inbox item of mine (the core's `core.inbox_item`): what it opens, what kind, from whom. */
export interface GistInboxItem {
  id: string;
  /** The discussion (a channel's) or the object (a bound discussion's subject) it opens. */
  openId: string;
  kind: string;
  state: string;
  actorId: string | null;
  createdAt: string;
}

export interface GistInput {
  me: string;
  /** Person id → name. */
  names: ReadonlyMap<string, string>;
  channels: readonly GistChannel[];
  objects: readonly GistObject[];
  /** `core.discussion` → its last message's time and how many it has. */
  discussions: ReadonlyMap<string, { lastMessageAt: string | null; messageCount: number }>;
  /** The messages the store holds (a conversation opened, the stream, the list's prefetch). */
  messages: readonly GistMessage[];
  /** Files of messages: a message without text but with an audio file is a voice message. */
  files: ReadonlyArray<{ parentId: string; mime: string }>;
  decisions: readonly GistDecision[];
  sources: readonly GistSource[];
  inbox: readonly GistInboxItem[];
  /** False on a server without AI: no “proposed: …” guesses. */
  ai?: boolean;
}

/* ------------------------------------------------------------------ output */

/** One fact of “what's new” (prototype `Fact`). */
export type Fact =
  | { kind: 'topics'; n: number; active: number }
  | { kind: 'decided'; text: string; more: number }
  | { kind: 'task'; labels: string[] }
  | { kind: 'proposed'; n: number; text: string }
  | { kind: 'threads'; n: number }
  | { kind: 'preview'; who?: string; text: string };

/** “Waiting on you” / “mentioned you” — a marker on the row; the items themselves belong to the Inbox tab. */
export interface Marker {
  kind: 'waiting' | 'mention';
  who: string[];
}

export interface ChatRow {
  /** The channel's id; an object's discussion id. */
  id: string;
  kind: 'channel' | 'dm' | 'object';
  title: string;
  /** The messenger's address of the conversation (`c/<id>`, `o/<discussionId>`). */
  path: string;
  discussionId: string;
  mode: ChannelMode;
  isPrivate: boolean;
  /** A DM's other people (its avatars). */
  people: string[];
  /** An object's module icon. */
  icon?: IconName;
  /** The last message's time (replies included); null — nothing was said yet. */
  lastAt: string | null;
  createdAt: string;
  unread: number;
  moving: boolean;
  marker?: Marker;
  facts: Fact[];
}

/* ------------------------------------------------------------------ rules */

const after = (a: string, since: string | null) => since === null || Date.parse(a) > Date.parse(since);
const byTime = (a: { createdAt: string; id: string }, b: { createdAt: string; id: string }) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);

/** Text of a message as one plain line (no markup, no quoted lines). */
export const plainLine = (s: string) =>
  s
    .replace(/```[\s\S]*?```/g, (m) => m.slice(3, -3))
    .replace(/^>.*$/gm, '')
    .replace(/[*_~`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

const firstName = (names: ReadonlyMap<string, string>, id: string) => (names.get(id) ?? 'Someone').trim().split(/\s+/)[0] || 'Someone';

/** The marker of a conversation: an open question to me wins over a mention. */
function markerOf(openIds: ReadonlySet<string>, inbox: readonly GistInboxItem[], names: ReadonlyMap<string, string>): Marker | undefined {
  const open = inbox.filter((i) => i.state === 'open' && openIds.has(i.openId)).toSorted(byTime);
  const who = (kind: string) => [...new Set(open.filter((i) => i.kind === kind && i.actorId).map((i) => i.actorId!))].map((id) => firstName(names, id));
  const q = who('messenger.question');
  if (q.length) return { kind: 'waiting', who: q };
  const m = who('core.mention');
  if (m.length) return { kind: 'mention', who: m };
  return undefined;
}

interface Place {
  kind: ChatRow['kind'];
  discussionId: string;
  /** The ids an inbox item of this conversation opens. */
  openIds: string[];
  channelId: string | null;
  mode: ChannelMode;
  since: string | null;
  oneToOne: boolean;
  topics: ReadStateData['topics'] | null;
}

/** What is new in one conversation since my mark, in the prototype's order: topics, decided, tasks, proposed, threads. */
function factsOf(p: Place, input: GistInput, msgs: readonly GistMessage[]): Fact[] {
  const { me } = input;
  const facts: Fact[] = [];
  // topics of a `threads` channel: new ones by others, and older ones that got replies (the read state's counters)
  if (p.topics && p.kind === 'channel' && p.mode === 'threads') {
    const t = Object.values(p.topics);
    const fresh = t.filter((x) => x.top && x.n > 0).length;
    const active = t.filter((x) => !x.top && x.n > 0).length;
    if (fresh || active) facts.push({ kind: 'topics', n: fresh, active });
  }
  // decisions recorded here by others since my mark, the latest first
  const decided = input.decisions
    .filter((d) => d.status === 'active' && d.createdBy !== me && (d.discussionId === p.discussionId || (!!p.channelId && d.channelId === p.channelId)) && after(d.createdAt, p.since))
    .toSorted((a, b) => byTime(b, a));
  if (decided.length) facts.push({ kind: 'decided', text: plainLine(decided[0]!.text), more: decided.length - 1 });
  // objects (tasks) made from a message here by others since my mark
  const here = new Set(msgs.map((m) => m.id));
  const made = input.sources
    .filter((s) => !s.decision && here.has(s.messageId) && s.createdBy !== me && after(s.createdAt, p.since))
    .toSorted((a, b) => byTime({ createdAt: a.createdAt, id: a.objectId }, { createdAt: b.createdAt, id: b.objectId }));
  const labels = [...new Set(made.map((s) => s.label))];
  if (labels.length) facts.push({ kind: 'task', labels });
  // messages that read like a decision or a task, nothing made from them yet — proposed, not decided
  const extracted = new Set(input.sources.map((s) => s.messageId));
  const proposed = (input.ai === false ? [] : msgs)
    .filter((m) => m.authorId !== me && after(m.createdAt, p.since) && !extracted.has(m.id))
    .toSorted(byTime)
    .flatMap((m) => {
      const l = looksLike(m.body);
      return l ? [l.title] : [];
    });
  if (proposed.length) facts.push({ kind: 'proposed', n: proposed.length, text: plainLine(proposed.at(-1)!) });
  // a `chat` channel or a DM: threads under its messages that got replies (a topic's counter above its root)
  if (p.topics && !(p.kind === 'channel' && p.mode === 'threads')) {
    const n = Object.values(p.topics).filter((x) => x.n > (x.top ? 1 : 0)).length;
    if (n) facts.push({ kind: 'threads', n });
  }
  return facts;
}

/** The last thing said, when the store holds it: the latest top-level message (else the latest reply). */
function previewOf(p: Place, input: GistInput, msgs: readonly GistMessage[], marker: Marker | undefined): Fact | undefined {
  const sorted = msgs.toSorted((a, b) => byTime(b, a));
  const last = sorted.find((m) => !m.parentId) ?? sorted[0];
  if (!last) return undefined;
  const files = input.files.filter((f) => f.parentId === last.id);
  const body = plainLine(last.body);
  const text = body || (files.some((f) => f.mime.startsWith('audio/')) ? 'Voice message' : files.length ? `${files.length} attachment${files.length > 1 ? 's' : ''}` : '');
  if (!text) return undefined;
  const mine = last.authorId === input.me;
  const name = last.authorName ?? firstName(input.names, last.authorId);
  // in a DM of two the row is the other person; “Sam waiting on you · Sam: …” says the name twice — the marker already did
  const who = mine ? 'You' : p.oneToOne || (marker?.who.length === 1 && marker.who[0] === name) ? undefined : name;
  return { kind: 'preview', who, text };
}

/** Every conversation of mine as a row: my channels and DMs (the caller passes the live ones), my objects' discussions. */
export function chatRows(input: GistInput): ChatRow[] {
  const byDiscussion = new Map<string, GistMessage[]>();
  for (const m of input.messages) {
    if (m.deleted || !m.discussionId) continue;
    const list = byDiscussion.get(m.discussionId);
    if (list) list.push(m);
    else byDiscussion.set(m.discussionId, [m]);
  }
  const row = (p: Place, base: Omit<ChatRow, 'moving' | 'marker' | 'facts' | 'lastAt'>): ChatRow => {
    const msgs = byDiscussion.get(p.discussionId) ?? [];
    const marker = markerOf(new Set(p.openIds), input.inbox, input.names);
    const facts = factsOf(p, input, msgs);
    const structural = facts.length > 0;
    if (!structural) {
      const pv = previewOf(p, input, msgs, marker);
      if (pv) facts.push(pv);
    }
    const lastKnown = msgs.reduce<string | null>((t, m) => (t === null || m.createdAt > t ? m.createdAt : t), null);
    const d = input.discussions.get(p.discussionId)?.lastMessageAt ?? null;
    const lastAt = d && lastKnown ? (d > lastKnown ? d : lastKnown) : (d ?? lastKnown);
    return { ...base, lastAt, marker, facts, moving: base.unread > 0 || !!marker || structural };
  };
  const out: ChatRow[] = [];
  for (const c of input.channels) {
    const others = c.memberIds.filter((x) => x !== input.me);
    const mode: ChannelMode = c.kind === 'dm' ? 'chat' : c.mode;
    out.push(
      row(
        { kind: c.kind, discussionId: c.discussionId, openIds: [c.discussionId, c.id], channelId: c.id, mode, since: c.read?.lastReadAt ?? null, oneToOne: c.kind === 'dm' && others.length === 1, topics: c.read?.topics ?? null },
        { id: c.id, kind: c.kind, title: c.title, path: `c/${c.id}`, discussionId: c.discussionId, mode, isPrivate: c.isPrivate, people: c.kind === 'dm' ? (others.length ? others : [input.me]) : [], createdAt: c.createdAt, unread: c.unread },
      ),
    );
  }
  for (const o of input.objects) {
    out.push(
      row(
        { kind: 'object', discussionId: o.discussionId, openIds: [o.discussionId, o.subjectId], channelId: null, mode: 'chat', since: o.lastReadAt, oneToOne: false, topics: null },
        { id: o.discussionId, kind: 'object', title: o.title, path: `o/${o.discussionId}`, discussionId: o.discussionId, mode: 'chat', isPrivate: false, people: [], icon: o.icon, createdAt: o.createdAt, unread: o.unread },
      ),
    );
  }
  return out;
}

/** Newest activity first; conversations where nothing was said yet after all of them, the newest created first. */
function byActivity(a: ChatRow, b: ChatRow): number {
  if (a.lastAt && b.lastAt) return b.lastAt.localeCompare(a.lastAt) || a.id.localeCompare(b.id);
  if (a.lastAt) return -1;
  if (b.lastAt) return 1;
  return b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id);
}

/** The Chats tab: Moving (something new, with a gist) and Quiet (read, compact). */
export function chatTiers(input: GistInput): { moving: ChatRow[]; quiet: ChatRow[] } {
  const rows = chatRows(input).toSorted(byActivity);
  return { moving: rows.filter((r) => r.moving), quiet: rows.filter((r) => !r.moving) };
}

/* ------------------------------------------------------------------ text */

export function markerText(r: Pick<ChatRow, 'marker' | 'kind' | 'people'>): string {
  const m = r.marker!;
  const oneToOne = r.kind === 'dm' && r.people.length === 1;
  const who = m.who.length > 2 ? `${m.who[0]} +${m.who.length - 1}` : m.who.join(', ');
  if (m.kind === 'waiting') return oneToOne ? 'Waiting on you' : `${who} waiting on you`;
  return oneToOne ? 'Mentioned you' : `${who} mentioned you`;
}

export function factText(f: Fact): string {
  switch (f.kind) {
    case 'topics':
      return [f.n ? `${f.n} new topic${f.n > 1 ? 's' : ''}` : '', f.active ? `${f.active} ${f.n ? 'more ' : ''}active` : ''].filter(Boolean).join(', ');
    case 'decided':
      return `decided: ${f.text}${f.more ? ` (+${f.more})` : ''}`;
    case 'task':
      return f.labels.join(', ');
    case 'proposed':
      return f.n > 1 ? `${f.n} proposed` : `proposed: ${f.text}`;
    case 'threads':
      return `${f.n} thread${f.n > 1 ? 's' : ''} moving`;
  }
  return f.who ? `${f.who}: ${f.text}` : f.text;
}

/** The row's second line as plain text: the marker first (it is attention), then the facts — `·` between. */
export function gistText(r: ChatRow): string {
  return [...(r.marker ? [markerText(r)] : []), ...r.facts.map(factText)].join(' · ');
}
