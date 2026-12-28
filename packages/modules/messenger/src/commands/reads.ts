/**
 * Read state (D25): where “New” starts for a person in a channel and what the sidebar counts. The server keeps the counters
 * as messages arrive — `messenger.read.track`, run by the subscriber of the core's `core.message.posted` (the event carries
 * no text, module-contract rule 9) — and the person's client marks what they read: the feed of a `chat` channel after 4 s at
 * its end, a topic when it is left.
 */
import { and, eq, sql } from 'drizzle-orm';
import { defineCommand, KolesError, type CommandContext } from '@koles/core';
import { channel, channelMember, readState } from '../schema.ts';
import { publishRead, startReading } from '../repo.ts';
import { countMessage, inputs, readTopicCounts } from '../shared.ts';

async function mine(ctx: CommandContext, channelId: string) {
  const [r] = await ctx.db.select().from(readState).where(and(eq(readState.channelId, channelId), eq(readState.accountId, ctx.actorId))).for('update');
  return r ?? null;
}

async function isMember(ctx: CommandContext, channelId: string) {
  const [m] = await ctx.db.select({ id: channelMember.accountId }).from(channelMember).where(and(eq(channelMember.channelId, channelId), eq(channelMember.accountId, ctx.actorId)));
  return !!m;
}

export const readCommands = {
  'messenger.read.mark': defineCommand({
    input: inputs.readMark,
    description: 'Mark a channel read (up to now): its unread count goes to zero and “New” moves',
    action: 'read.mark',
    ai: false,
    target: (i) => i.channelId,
    handler: async (ctx, i) => {
      let r = await mine(ctx, i.channelId);
      if (!r) {
        if (!(await isMember(ctx, i.channelId))) return { changed: false }; // a public channel read without joining it
        r = await startReading(ctx, i.channelId, ctx.actorId);
      }
      const now = Date.now();
      const at = new Date(i.at ? Math.min(Date.parse(i.at), now) : now).toISOString();
      if (!r.unreadTop && !r.unreadAll && !Object.keys(r.topics).length && new Date(r.lastReadAt).getTime() >= Date.parse(at)) return { changed: false };
      const [next] = await ctx.db
        .update(readState)
        .set({ lastReadAt: sql`greatest(${readState.lastReadAt}, ${at}::timestamptz)`, unreadTop: 0, unreadAll: 0, topics: {} })
        .where(eq(readState.id, r.id))
        .returning();
      publishRead(ctx, next!);
      return { changed: true };
    },
  }),

  'messenger.read.topic': defineCommand({
    input: inputs.readTopic,
    description: 'Mark one topic (or thread) of a channel read',
    action: 'read.mark',
    ai: false,
    target: (i) => i.channelId,
    handler: async (ctx, i) => {
      const r = await mine(ctx, i.channelId);
      if (!r?.topics[i.messageId]?.n) return { changed: false }; // nothing unread in it
      const counts = readTopicCounts(r, i.messageId, new Date().toISOString());
      const [next] = await ctx.db.update(readState).set(counts).where(eq(readState.id, r.id)).returning();
      publishRead(ctx, next!);
      return { changed: true };
    },
  }),

  /**
   * The subscriber's command (never from a person or the AI): a message of a channel arrived, was deleted or came back —
   * the unread counters of its other members move, if it is one they had not read (`shared.ts#countMessage`).
   */
  'messenger.read.track': defineCommand({
    input: inputs.readTrack,
    description: 'A message of a channel arrived, went or came back: the unread counters of its other members move',
    action: 'read.mark',
    ai: false,
    handler: async (ctx, i) => {
      if (ctx.source !== 'event') throw new KolesError('forbidden', 'unread counters move only with the messages themselves');
      const [c] = await ctx.db.select({ id: channel.id }).from(channel).where(eq(channel.discussionId, i.discussionId));
      if (!c) return { counted: 0 }; // not a channel's discussion
      const members = await ctx.db.select({ id: channelMember.accountId }).from(channelMember).where(eq(channelMember.channelId, c.id));
      const by = i.kind === 'deleted' ? -1 : 1;
      let counted = 0;
      for (const { id } of members) {
        if (id === i.authorId) continue; // one's own messages are never unread
        const [prev] = await ctx.db.select().from(readState).where(and(eq(readState.channelId, c.id), eq(readState.accountId, id))).for('update');
        const r = prev ?? (await startReading(ctx, c.id, id));
        const counts = countMessage({ ...r, lastReadAt: new Date(r.lastReadAt).toISOString() }, { id: i.messageId, parentId: i.parentId, createdAt: i.createdAt }, by);
        if (!counts) continue;
        const [next] = await ctx.db.update(readState).set(counts).where(eq(readState.id, r.id)).returning();
        publishRead(ctx, next!);
        counted++;
      }
      return { counted };
    },
  }),

  /* ---------------------------------------------------------------- undo (ADR 0016 §4) */

  'messenger.read.revert': defineCommand({
    input: inputs.readRevert,
    description: 'Undo: a read state back as it was',
    action: 'channel.revert',
    ai: false,
    handler: async (ctx, i) => {
      if (ctx.source !== 'undo') throw new KolesError('forbidden', 'only an undo reverts a read state');
      const [next] = await ctx.db.update(readState).set({ lastReadAt: i.lastReadAt, unreadTop: i.unreadTop, unreadAll: i.unreadAll, topics: i.topics }).where(eq(readState.id, i.id)).returning();
      if (!next) throw new KolesError('not_found', 'read state not found');
      publishRead(ctx, next);
      return { id: i.id };
    },
  }),

  'messenger.read.discard': defineCommand({
    input: inputs.channelId,
    description: 'Undo of a first read state: it is gone',
    action: 'channel.revert',
    ai: false,
    handler: async (ctx, i) => {
      if (ctx.source !== 'undo') throw new KolesError('forbidden', 'only an undo discards a read state');
      const [gone] = await ctx.db.delete(readState).where(eq(readState.id, i.id)).returning();
      if (gone) publishRead(ctx, gone, true);
      return { id: i.id };
    },
  }),
};
