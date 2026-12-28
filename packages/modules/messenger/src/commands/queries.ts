/**
 * messenger — its queries. Who sees a public channel is the core's to decide (ADR 0019 §1, §3: the members marker of the
 * channel's audience — every member but a guest, by their role now); the module keeps no list of the space's people.
 */
import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { AUDIENCE_MEMBERS, defineQuery } from '@koles/core';
import { channel, channelMember } from '../schema.ts';
import { normalizeName } from '../shared.ts';

export const messengerQueries = {
  'messenger.channel.find': defineQuery({
    input: z.object({ name: z.string().min(1).max(100) }),
    action: '*',
    description: 'A channel by its name (#general), if you see it: its id and its discussion',
    handler: async (ctx, i) => {
      const [c] = await ctx.db
        .select()
        .from(channel)
        .where(and(eq(channel.kind, 'channel'), eq(channel.name, normalizeName(i.name)), isNull(channel.discardedAt)));
      if (!c) return null;
      const [member] = await ctx.db.select({ id: channelMember.accountId }).from(channelMember).where(and(eq(channelMember.channelId, c.id), eq(channelMember.accountId, ctx.actorId)));
      // a public channel: whoever passes the members marker (not a guest) — the core's read rule, `canSee`
      return member || (!c.isPrivate && ctx.canSee([AUDIENCE_MEMBERS])) ? { id: c.id, discussionId: c.discussionId } : null;
    },
  }),
};
