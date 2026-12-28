/**
 * “Needs you” — who a message of a conversation asks for, deterministic (port of the prototype's `ai/local.ts#needsYou`,
 * `addressedTo`, `repliedAfter`; mod-messenger-ux «Inbox “требует меня”», grill Q8/Q15). Pure and shared: the server's
 * producers (`subscribers.ts`) run them on every message, whichever way it came (ADR 0020: the names are the space's
 * directory, closing is the producer's `ctx.inbox.resolve`). The items are the core's inbox (`ctx.notify`, ADR 0018 §3);
 * mentions are the core's own (`core.mention`) — never produced here again.
 *
 *   question   a question or a request (`?`, “can you…”, “please…”) in a 1:1 DM → the other person; in any conversation,
 *              to a member named at the start of a sentence or before a comma (“Maria, can you…”) without an @mention →
 *              that member. Section Questions (`messenger.question`), once per message and person.
 *   thread     a reply in a thread → its first message's author and everyone who wrote in it (not the one replying, not
 *              the ones it @mentions or asks). Section Threads (`messenger.thread`), one open item per thread counting up.
 *   answered   my later message in the same place closes my item (Done, resolved): the same thread (a topic of a
 *              `threads` channel; a thread of a `chat` one), the top level of a `chat` channel, anything later in a DM —
 *              the messenger's questions and threads and the core's mention there.
 *   never      `@ai` messages (asked of the AI, not of people), AI answers, system and seed messages.
 */

/** A request without a question mark (prototype `REQUEST_RE`), English and a few Russian ones. */
export const REQUEST_RE =
  /(?:^|[^\p{L}])(can you|could you|would you|please|can someone|anyone|let me know|review|approve|thoughts\??|need (?:someone|you) to|можешь|можете|сможешь|пожалуйста|подскажи(?:те)?|посмотри(?:те)?)(?=$|[^\p{L}])/iu;
/** `@ai` in a message: it asks the AI (D52), not the people here. */
export const AI_CALL_RE = /(?:^|\s)@ai(?=$|[^\p{L}\p{N}_])/iu;

export const QUESTION_KIND = 'messenger.question';
export const THREAD_KIND = 'messenger.thread';
/** The messenger's sections of the inbox (the `inboxSections` slot; the prototype's “Questions to you” and “Threads”). */
export const INBOX_SECTIONS = [
  { id: 'questions', title: 'Questions to you', kinds: [QUESTION_KIND] },
  { id: 'threads', title: 'Threads', kinds: [THREAD_KIND] },
] as const;

/** Only a person's own words ask anyone: typed (`ui`) or sent through the API (`api`). */
export const HUMAN_SOURCES: ReadonlySet<string> = new Set(['ui', 'api']);

/** The text without quoted lines (`> …` — someone else's words) and code. */
const own = (body: string) =>
  body
    .replace(/```[\s\S]*?```/g, ' ')
    .split('\n')
    .filter((l) => !/^\s*>/.test(l))
    .join('\n');

/** A question or a request (prototype: `/\?/.test(text) || REQUEST_RE.test(text)`). */
export function isQuestion(body: string): boolean {
  const t = own(body);
  return /\?/.test(t) || REQUEST_RE.test(t);
}

export const asksAi = (body: string) => AI_CALL_RE.test(body);

export const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? '';

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The people a message names the way one addresses someone (prototype `addressedTo.byName`): the first name at the start of
 * a sentence, before a comma or a dash, or right before `?` — “Maria, can you…”, “…ready? Alex check it”, “what do you
 * think, Maria?”; “thanks Maria for the notes” is not (a name inside a sentence). `@Maria` is a mention, not this.
 * Names shorter than 2 letters never match.
 */
export function addressedByName(body: string, people: ReadonlyArray<{ id: string; name: string }>): string[] {
  const t = own(body);
  const out: string[] = [];
  for (const p of people) {
    const fn = firstName(p.name);
    if (fn.length < 2 || !/\p{L}/u.test(fn)) continue;
    const n = escapeRe(fn);
    const re = new RegExp(`(?:^|[.!?]\\s+)${n}(?![\\p{L}\\p{N}_])|(?<![\\p{L}\\p{N}_@])${n}\\s*[,—–-]|(?<![\\p{L}\\p{N}_@])${n}\\?`, 'iu');
    if (re.test(t)) out.push(p.id);
  }
  return out;
}

/** What the rules read of a message. */
export interface MessageFacts {
  id: string;
  authorId: string;
  body: string;
  source: string;
  parentId: string | null;
  /** Account ids it @mentions (the core makes those items). */
  mentions: readonly string[];
}

/** What the rules read of its conversation. */
export interface ConversationFacts {
  kind: 'channel' | 'dm';
  memberIds: readonly string[];
}

/** Does the message ask anyone at all (not the AI, not a machine)? */
export const asksPeople = (m: Pick<MessageFacts, 'body' | 'source'>) => HUMAN_SOURCES.has(m.source) && !asksAi(m.body) && !!m.body.trim();

/** The other person of a 1:1 DM a question goes to (null — not a 1:1 DM, or not a question). */
export function dmQuestionTo(m: MessageFacts, c: ConversationFacts): string | null {
  if (c.kind !== 'dm' || c.memberIds.length !== 2 || !c.memberIds.includes(m.authorId)) return null;
  if (!asksPeople(m) || !isQuestion(m.body)) return null;
  const other = c.memberIds.find((x) => x !== m.authorId)!;
  return m.mentions.includes(other) ? null : other;
}

/** Members a question names without @mentioning them (never the author, never the other one of a 1:1 DM — the DM rule has them). */
export function namedQuestionTo(m: MessageFacts, c: ConversationFacts, people: ReadonlyArray<{ id: string; name: string }>): string[] {
  if (!asksPeople(m) || !isQuestion(m.body)) return [];
  const members = new Set(c.memberIds);
  if (c.kind === 'dm' && c.memberIds.length === 2) return [];
  return addressedByName(
    m.body,
    people.filter((p) => members.has(p.id) && p.id !== m.authorId && !m.mentions.includes(p.id)),
  );
}

/**
 * Who a reply in a thread tells (prototype “topics I took part in, with new replies”): the thread's first author and those
 * who wrote in it, minus the one replying, the ones it @mentions and the ones it asks (they have their item already).
 */
export function threadRecipients(reply: MessageFacts, root: { authorId: string }, repliers: readonly string[], asked: readonly string[]): string[] {
  if (!reply.parentId || !HUMAN_SOURCES.has(reply.source) || asksAi(reply.body)) return [];
  const skip = new Set([reply.authorId, ...reply.mentions, ...asked]);
  return [...new Set([root.authorId, ...repliers])].filter((id) => !skip.has(id));
}

/** The inbox line of a thread item: to the one who started the thread, and to the others in it. */
export const threadTitle = (rootAuthor: boolean) => (rootAuthor ? 'replied to your thread' : 'replied in a thread you’re in');
export const questionTitle = (how: 'dm' | 'name') => (how === 'dm' ? 'asked you' : 'asked you · no @mention');

/** Where an answer counts: a DM — anywhere later; a thread — itself; a `threads` channel's topic — its thread; `chat` — top level. */
export type Place = 'dm' | 'chat' | 'threads';

/** The place of a conversation: a DM, or a channel's mode. */
export const placeOf = (c: { kind: 'channel' | 'dm'; mode: 'chat' | 'threads' }): Place => (c.kind === 'dm' ? 'dm' : c.mode);

/** The thread a message belongs to in a place (null — the top level of a `chat` conversation). */
export const threadOf = (m: { id: string; parentId: string | null }, place: Place) => m.parentId ?? (place === 'threads' ? m.id : null);

/**
 * Does my message `reply` answer the inbox item about `subject` (a message of the same discussion)? Only a message written
 * after it, by me, in the same place (prototype `repliedAfter`). A thread item's subject is its first message: a reply in
 * that thread answers it.
 */
export function answers(
  item: { kind: string; recipientId: string },
  subject: { id: string; discussionId: string; parentId: string | null; createdAt: string },
  reply: { id: string; discussionId: string; parentId: string | null; authorId: string; createdAt: string; source?: string },
  place: Place,
): boolean {
  if (reply.authorId !== item.recipientId || reply.discussionId !== subject.discussionId || reply.id === subject.id) return false;
  if (reply.source === 'ai') return false; // an AI answer posted for me is not my answer
  if (Date.parse(reply.createdAt) <= Date.parse(subject.createdAt)) return false;
  if (item.kind === THREAD_KIND) return reply.parentId === subject.id;
  if (place === 'dm') return true;
  return threadOf(reply, place) === threadOf(subject, place);
}
