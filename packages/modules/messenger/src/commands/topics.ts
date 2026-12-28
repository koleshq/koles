/**
 * Topics of a `threads` channel (mod-messenger-ux «Каналы и режимы»): every top-level message is a topic, its title is
 * optional — a person's here, the AI's suggestion in M2. The title is an object of the graph (`messenger.topic`) whose root
 * of visibility is the channel's discussion (ADR 0018 §1): whoever sees the messages sees their titles. A person's status
 * line — `status.ts`.
 */
import { randomUUID } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import { defineCommand, KolesError, type CommandContext } from '@koles/core';
import { topicMeta } from '../schema.ts';
import { loadChannel } from '../repo.ts';
import { inputs, TOPIC, type TopicData } from '../shared.ts';

type TopicRow = typeof topicMeta.$inferSelect;
const iso = (s: string | null) => (s ? new Date(s).toISOString() : null);

function publishTopic(ctx: CommandContext, t: TopicRow, discussionId: string) {
  const data: TopicData = { channelId: t.channelId, discussionId, messageId: t.messageId, title: t.title, titledBy: t.titledBy, ai: t.ai, createdAt: iso(t.createdAt)! };
  ctx.entity({ id: t.id, type: TOPIC, title: t.title || 'Untitled topic', state: 'open', audience: null, aclRef: discussionId, data: { ...data }, deleted: !!t.discardedAt });
}

async function topicOf(ctx: CommandContext, id: string) {
  const [t] = await ctx.db.select().from(topicMeta).where(and(eq(topicMeta.id, id), isNull(topicMeta.discardedAt)));
  if (!t) throw new KolesError('not_found', 'topic not found');
  return t;
}

export const topicCommands = {
  'messenger.topic.setTitle': defineCommand({
    input: inputs.topicSetTitle,
    description: 'Give a topic of a threads channel its title (empty clears it); `ai` — the AI’s suggested title, accepted as it was',
    action: 'topic.title',
    target: (i) => i.channelId,
    handler: async (ctx, i) => {
      const { row } = await loadChannel(ctx, i.channelId);
      if (row.archivedAt) throw new KolesError('conflict', 'the channel is archived: its topics keep their titles until it is restored');
      // the topic is a top-level message of this channel's discussion that the actor sees
      const m = await ctx.getEntity(i.messageId);
      const d = m?.data as { discussionId?: string; parentId?: string | null } | undefined;
      if (!m || m.type !== 'core.message' || d?.discussionId !== row.discussionId) throw new KolesError('not_found', 'no such message in this channel');
      if (d.parentId) throw new KolesError('bad_input', 'a reply is not a topic — title its first message');
      const title = i.title.trim();
      const ai = !!i.ai && !!title;
      const [prev] = await ctx.db.select().from(topicMeta).where(eq(topicMeta.messageId, i.messageId));
      const [t] = prev
        ? await ctx.db.update(topicMeta).set({ title, ai, titledBy: ctx.actorId, discardedAt: null }).where(eq(topicMeta.id, prev.id)).returning()
        : await ctx.db.insert(topicMeta).values({ id: i.id ?? randomUUID(), tenantId: ctx.tenantId, channelId: row.id, messageId: i.messageId, title, ai, titledBy: ctx.actorId }).returning();
      publishTopic(ctx, t!, row.discussionId);
      return { id: t!.id };
    },
  }),

  'messenger.topic.revert': defineCommand({
    input: inputs.topicRevert,
    description: 'Undo: a topic title back as it was',
    action: 'channel.revert',
    ai: false,
    handler: async (ctx, i) => {
      if (ctx.source !== 'undo') throw new KolesError('forbidden', 'only an undo reverts a title');
      const t = await topicOf(ctx, i.id);
      const { row } = await loadChannel(ctx, t.channelId);
      const [next] = await ctx.db.update(topicMeta).set({ title: i.title, ai: !!i.ai }).where(eq(topicMeta.id, t.id)).returning();
      publishTopic(ctx, next!, row.discussionId);
      return { id: t.id };
    },
  }),

  'messenger.topic.discard': defineCommand({
    input: inputs.channelId,
    description: 'Undo of a first title: the topic has none again',
    action: 'channel.revert',
    ai: false,
    handler: async (ctx, i) => {
      if (ctx.source !== 'undo') throw new KolesError('forbidden', 'only an undo discards a title');
      const t = await topicOf(ctx, i.id);
      const { row } = await loadChannel(ctx, t.channelId);
      const [next] = await ctx.db.update(topicMeta).set({ discardedAt: new Date().toISOString() }).where(eq(topicMeta.id, t.id)).returning();
      publishTopic(ctx, next!, row.discussionId);
      return { id: t.id };
    },
  }),
};
