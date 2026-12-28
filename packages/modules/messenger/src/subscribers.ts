/**
 * The messenger's inbox producers (M3; ADR 0018 §3 — `ctx.notify` is the only way a module says “this needs you”; ADR 0020 —
 * the producer closes its items itself and reads the directory of members; the rules are `domain/needs-you.ts`, port of
 * the prototype's `needsYou`):
 *
 *   events     `core.message.posted / edited` of a channel's discussion (ids only, module-contract rule 9) →
 *              `messenger.needs.track`, run as the message's author (`source: 'event'`, a key per event — a second delivery
 *              is a replay), whichever way the message came (a client, the API, another device):
 *   question   a question in a 1:1 DM → the other person; a question naming members without an @mention (“Maria, can
 *              you…”) → them — the names are the space's directory (`ctx.members()`, ADR 0020 §2). Section Questions.
 *   thread     a reply in a thread → its first author and those who wrote in it (Threads, one open item per thread
 *              counting up).
 *   answered   a new message of the author closes the author's waiting items it answers (the same thread, the top level
 *              of a chat, anything later in a DM — `answers`): the messenger's questions and threads, and the core's
 *              mention in this channel — `ctx.inbox.resolve(…, as: 'done')` (ADR 0020 §1), live in the author's inbox.
 *   gone       a deleted message needs nothing: its items leave by themselves (the core hides an item whose subject is
 *              gone, ADR 0018 §3 «производное»), and a restored one brings them back.
 *   once       `mod_messenger.asked` — one signal per message and person, whichever rule comes first: an edit or a
 *              repeat never tells anyone twice, a dealt-with item does not come back.
 */
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { defineCommand, KolesError, type CommandContext, type DomainEvent, type EntityRow } from '@koles/core';
import { asked, channel } from './schema.ts';
import { membersOf } from './repo.ts';
import {
  answers,
  asksPeople,
  dmQuestionTo,
  HUMAN_SOURCES,
  isQuestion,
  namedQuestionTo,
  placeOf,
  questionTitle,
  QUESTION_KIND,
  threadRecipients,
  threadTitle,
  THREAD_KIND,
  type ConversationFacts,
  type MessageFacts,
  type Place,
} from './domain/needs-you.ts';

/** `core.message.*` (ADR 0018 §2) — without text: who, where, a reply to what, when. */
export interface MessageEvent {
  messageId: string;
  discussionId: string;
  /** The module that set the discussion up: only the messenger's are channels. */
  ownerModule: string | null;
  /** The object a bound discussion belongs to (a task, a cycle); null — a standalone one (a channel's). */
  subjectId?: string | null;
  /** Whom it mentions (an edit: whom it newly mentions). */
  mentions?: string[];
  authorId: string;
  parentId: string | null;
  createdAt: string;
}

/** The unread counters follow a channel's messages: arrived, deleted, restored (no other discussion's). */
const track = (kind: 'posted' | 'deleted' | 'restored') => (e: DomainEvent<MessageEvent>) =>
  e.payload.ownerModule === 'messenger'
    ? [{ command: 'messenger.read.track', input: { kind, messageId: e.payload.messageId, discussionId: e.payload.discussionId, parentId: e.payload.parentId ?? null, authorId: e.payload.authorId, createdAt: e.payload.createdAt } }]
    : [];

/** The Objects section (D31) follows the messages of discussions bound to another module's object (`commands/objects.ts`). */
const objects = (kind: 'posted' | 'edited' | 'deleted' | 'restored') => (e: DomainEvent<MessageEvent>) => {
  const p = e.payload;
  if (!p.subjectId || p.ownerModule === 'messenger') return [];
  if (kind === 'edited' && !p.mentions?.length) return [];
  return [{ command: 'messenger.object.track', input: { kind, messageId: p.messageId, discussionId: p.discussionId, subjectId: p.subjectId, authorId: p.authorId, mentions: p.mentions ?? [], createdAt: p.createdAt } }];
};

/** Who a channel's message needs: a new one, and an edited one (it may have become a question). */
const needs = (kind: 'posted' | 'edited') => (e: DomainEvent<MessageEvent>) =>
  e.payload.ownerModule === 'messenger' ? [{ command: 'messenger.needs.track', input: { kind, messageId: e.payload.messageId, discussionId: e.payload.discussionId } }] : [];

export const subscribers = {
  'core.message.posted': (e: DomainEvent<MessageEvent>) => [...track('posted')(e), ...needs('posted')(e), ...objects('posted')(e)],
  'core.message.edited': (e: DomainEvent<MessageEvent>) => [...needs('edited')(e), ...objects('edited')(e)],
  'core.message.deleted': (e: DomainEvent<MessageEvent>) => [...track('deleted')(e), ...objects('deleted')(e)],
  'core.message.restored': (e: DomainEvent<MessageEvent>) => [...track('restored')(e), ...objects('restored')(e)],
};

/* ------------------------------------------------------------------ the commands */

const id = z.uuid();
const trackInput = z.object({ kind: z.enum(['posted', 'edited']), messageId: id, discussionId: id });

/** The facts of a live message of a channel (null — not a message, deleted, or not one of a live channel). */
async function load(ctx: CommandContext, messageId: string): Promise<{ m: MessageFacts; discussionId: string; conv: ConversationFacts; place: Place; createdAt: string } | null> {
  const e: EntityRow | null = await ctx.getEntity(messageId);
  if (!e || e.type !== 'core.message' || e.data.deleted) return null;
  const d = e.data as { discussionId: string; authorId: string; body?: string; source?: string; parentId?: string | null; mentions?: string[]; createdAt: string };
  const [c] = await ctx.db
    .select({ id: channel.id, kind: channel.kind, mode: channel.mode, archivedAt: channel.archivedAt, discardedAt: channel.discardedAt })
    .from(channel)
    .where(eq(channel.discussionId, d.discussionId));
  if (!c || c.archivedAt || c.discardedAt) return null;
  return {
    m: { id: e.id, authorId: d.authorId, body: d.body ?? '', source: d.source ?? 'ui', parentId: d.parentId ?? null, mentions: d.mentions ?? [] },
    discussionId: d.discussionId,
    conv: { kind: c.kind, memberIds: await membersOf(ctx, c.id) },
    place: placeOf(c),
    createdAt: d.createdAt,
  };
}

/** Record the signals; returns the people told for the first time (the rest had one about this message already). */
async function firstTime(ctx: CommandContext, messageId: string, people: readonly string[], kind: 'question' | 'thread'): Promise<string[]> {
  if (!people.length) return [];
  const rows = await ctx.db
    .insert(asked)
    .values(people.map((accountId) => ({ tenantId: ctx.tenantId, messageId, accountId, kind })))
    .onConflictDoNothing()
    .returning({ accountId: asked.accountId });
  return rows.map((r) => r.accountId);
}

function askQuestion(ctx: CommandContext, m: MessageFacts, to: readonly string[], how: 'dm' | 'name') {
  if (!to.length) return;
  ctx.notify({ recipients: [...to], kind: QUESTION_KIND, section: 'questions', subjectId: m.id, title: questionTitle(how), preview: m.body, dedupKey: `question:${m.id}` });
}

/** Kinds an answer closes: the messenger's questions and threads, and the core's mention in the channel. */
const CLOSABLE = [QUESTION_KIND, THREAD_KIND, 'core.mention'];

/**
 * The author's new message closes the author's waiting items it answers (ADR 0020 §1: `ctx.inbox.resolve`, the actor's
 * own items — the core's mention in this channel included). Only a person's own words answer (not the AI, not the seed).
 */
async function closeAnswered(ctx: CommandContext, x: NonNullable<Awaited<ReturnType<typeof load>>>): Promise<number> {
  const { m, discussionId, place } = x;
  if (m.authorId !== ctx.actorId || !HUMAN_SOURCES.has(m.source)) return 0;
  const waiting = (await ctx.inbox.open({ recipients: [m.authorId], kinds: CLOSABLE })).filter((it) => it.openId === discussionId && it.subjectId !== m.id);
  const reply = { id: m.id, discussionId, parentId: m.parentId, authorId: m.authorId, createdAt: x.createdAt, source: m.source };
  const done: string[] = [];
  for (const it of waiting) {
    const s = await ctx.getEntity(it.subjectId);
    if (!s || s.type !== 'core.message') continue;
    const d = s.data as { discussionId?: string; parentId?: string | null; createdAt?: string };
    const about = { id: s.id, discussionId: d.discussionId ?? '', parentId: d.parentId ?? null, createdAt: d.createdAt ?? '' };
    if (answers({ kind: it.kind, recipientId: it.recipientId }, about, reply, place)) done.push(it.id);
  }
  if (!done.length) return 0;
  return (await ctx.inbox.resolve({ ids: done, as: 'done' })).ids.length;
}

/** Members of the conversation a question names without an @mention — by the space's directory (ADR 0020 §2). */
async function namedIn(ctx: CommandContext, m: MessageFacts, conv: ConversationFacts): Promise<string[]> {
  if (!asksPeople(m) || !isQuestion(m.body) || (conv.kind === 'dm' && conv.memberIds.length === 2)) return [];
  const people = (await ctx.members()).map((p) => ({ id: p.id, name: p.name }));
  return namedQuestionTo(m, conv, people);
}

export const needsCommands = {
  /**
   * The subscriber's command (never a person's or the AI's): a channel's message arrived or was edited — a question in a 1:1
   * DM or one naming members asks them; a new reply in a thread tells the thread's people; a new message closes what it
   * answers of its author's.
   */
  'messenger.needs.track': defineCommand({
    input: trackInput,
    description: 'A message of a channel arrived or was edited: the people it needs get it in their inbox, what it answers leaves the author’s',
    action: 'needs.address',
    ai: false,
    handler: async (ctx, i) => {
      if (ctx.source !== 'event') throw new KolesError('forbidden', 'the inbox follows the messages themselves');
      const x = await load(ctx, i.messageId);
      if (!x || x.discussionId !== i.discussionId) return { questions: 0, thread: 0, answered: 0 };
      const { m, conv } = x;
      const answered = i.kind === 'posted' ? await closeAnswered(ctx, x) : 0;
      const dm = dmQuestionTo(m, conv);
      const questions = dm ? await firstTime(ctx, m.id, [dm], 'question') : [];
      askQuestion(ctx, m, questions, 'dm');
      const named = await namedIn(ctx, m, conv);
      const byName = await firstTime(ctx, m.id, named, 'question');
      askQuestion(ctx, m, byName, 'name');
      const askedNow = questions.length + byName.length;
      if (i.kind !== 'posted' || !m.parentId) return { questions: askedNow, thread: 0, answered };
      const root = await ctx.getEntity(m.parentId);
      if (!root || root.type !== 'core.message' || root.data.deleted) return { questions: askedNow, thread: 0, answered };
      const rootAuthor = String(root.data.authorId);
      const { messages } = await ctx.discussion.messages(x.discussionId, { parentId: root.id, limit: 200 });
      const to = await firstTime(ctx, m.id, threadRecipients(m, { authorId: rootAuthor }, messages.map((r) => r.authorId), [...(dm ? [dm] : []), ...named]), 'thread');
      // one open item per thread and person (it counts up); the one who started the thread reads it differently
      for (const [group, title] of [
        [to.filter((p) => p === rootAuthor), threadTitle(true)],
        [to.filter((p) => p !== rootAuthor), threadTitle(false)],
      ] as const) {
        if (group.length) ctx.notify({ recipients: [...group], kind: THREAD_KIND, section: 'threads', subjectId: root.id, title, preview: m.body, dedupKey: `thread:${root.id}` });
      }
      return { questions: askedNow, thread: to.length, answered };
    },
  }),
};
