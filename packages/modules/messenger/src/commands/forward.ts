/**
 * Forwarding a message (M4; mod-messenger-ux «Сообщение — на канал в сайдбаре → переслать со ссылкой на оригинал»,
 * prototype `forwardMessage`): a new message in the channel or DM it goes to — the forwarder's own line, if any — that
 * carries the original **by a link**, never a copy of its text:
 *
 *   entity    `messenger.forward` (seen through the target's discussion): tells every reader of the new message that it is
 *             a forward and of what — by id. The original's text, author and channel are read in the reader's own rights;
 *             who cannot see it reads “a message in a private channel” (mod-messenger «Размещение ≠ доступ», as M2's source).
 *   relation  `messenger.forwarded` new message → original (ADR 0018 §1: an edge of the graph, seen by whoever sees both).
 *   again     a forward forwarded again points at the first original (when the forwarder sees it).
 *
 * Who may: a member of the target who sees the original; not into an archived (read-only, ADR 0019 §2) channel. One undo
 * takes back the message, the forward and the link.
 */
import { randomUUID } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import { defineCommand, KolesError, type CommandContext, type EntityRow } from '@koles/core';
import { channel, forward } from '../schema.ts';
import { loadChannel } from '../repo.ts';
import { FORWARD, FORWARDED, inputs, type ForwardData } from '../shared.ts';

type ForwardRow = typeof forward.$inferSelect;
const iso = (s: string) => new Date(s).toISOString();

export function forwardData(f: ForwardRow): ForwardData {
  return { messageId: f.messageId, channelId: f.channelId, sourceId: f.sourceId, sourceChannelId: f.sourceChannelId, createdBy: f.createdBy, createdAt: iso(f.createdAt) };
}

function publishForward(ctx: CommandContext, f: ForwardRow, discussionId: string) {
  ctx.entity({ id: f.id, type: FORWARD, title: 'Forwarded message', state: 'open', audience: null, aclRef: discussionId, data: { ...forwardData(f) }, deleted: !!f.discardedAt });
}

const liveMessage = (e: EntityRow | null) => (e && e.type === 'core.message' && !e.data.deleted ? e : null);

/** The message to point at: the one given, or — when it is itself a forward — its original, if the actor sees that. */
async function originalOf(ctx: CommandContext, sourceId: string): Promise<EntityRow> {
  const src = liveMessage(await ctx.getEntity(sourceId));
  if (!src) throw new KolesError('not_found', 'message not found');
  const [earlier] = await ctx.db.select({ sourceId: forward.sourceId }).from(forward).where(and(eq(forward.messageId, src.id), isNull(forward.discardedAt)));
  return (earlier && liveMessage(await ctx.getEntity(earlier.sourceId))) || src;
}

export const forwardCommands = {
  'messenger.message.forward': defineCommand({
    input: inputs.forward,
    description: 'Forward a message to a channel or a DM you are in: a new message there with a link to the original (never a copy of its text)',
    action: 'message.forward',
    target: (i) => i.channelId,
    handler: async (ctx, i) => {
      const { row, memberIds } = await loadChannel(ctx, i.channelId);
      if (row.archivedAt) throw new KolesError('conflict', 'this channel is archived: nothing can be forwarded to it', { readOnly: true });
      if (!memberIds.includes(ctx.actorId)) throw new KolesError('forbidden', row.kind === 'dm' ? 'you are not in this conversation' : `join #${row.name} to forward to it`);
      const src = await originalOf(ctx, i.sourceId);
      const srcDiscussion = typeof src.data.discussionId === 'string' ? src.data.discussionId : '';
      const [srcChannel] = srcDiscussion ? await ctx.db.select({ id: channel.id }).from(channel).where(and(eq(channel.discussionId, srcDiscussion), isNull(channel.discardedAt))) : [];
      const m = await ctx.discussion.post(row.discussionId, { id: i.id, body: i.note?.trim() ?? '' });
      const [f] = await ctx.db
        .insert(forward)
        .values({ id: i.forwardId ?? randomUUID(), tenantId: ctx.tenantId, messageId: m.id, channelId: row.id, sourceId: src.id, sourceChannelId: srcChannel?.id ?? null, createdBy: ctx.actorId })
        .returning();
      publishForward(ctx, f!, row.discussionId);
      ctx.relate({ type: FORWARDED, fromId: m.id, toId: src.id });
      return { id: m.id, forwardId: f!.id, sourceId: src.id };
    },
  }),

  'messenger.forward.discard': defineCommand({
    input: inputs.channelId,
    description: 'Undo of a forward: it is gone (its message is deleted by the same undo)',
    action: 'channel.revert',
    ai: false,
    handler: async (ctx, i) => {
      if (ctx.source !== 'undo') throw new KolesError('forbidden', 'only an undo discards a forward');
      const [f] = await ctx.db.update(forward).set({ discardedAt: new Date().toISOString() }).where(eq(forward.id, i.id)).returning();
      if (!f) return { id: i.id };
      const [c] = await ctx.db.select({ discussionId: channel.discussionId }).from(channel).where(eq(channel.id, f.channelId));
      publishForward(ctx, f, c!.discussionId);
      return { id: i.id };
    },
  }),
};
