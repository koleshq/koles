/**
 * One person's sidebar (prototype `Sidebar`, `moveSidebarItem`): what they starred and in what order, and the order of their
 * Channels — `messenger.sidebar_pref`, seen by them only. One command sets the lists (the client computes them from a star,
 * a drag or ⌥↑/⌥↓); its undo sets the earlier ones back.
 */
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { defineCommand, KolesError, type CommandContext } from '@koles/core';
import { sidebarPref } from '../schema.ts';
import { inputs, SIDEBAR_PREF, type SidebarPrefData } from '../shared.ts';

type PrefRow = typeof sidebarPref.$inferSelect;
const uniq = (xs: readonly string[]) => [...new Set(xs)];

function publish(ctx: CommandContext, r: PrefRow) {
  const data: SidebarPrefData = { accountId: r.accountId, starred: r.starred, channelOrder: r.channelOrder };
  ctx.entity({ id: r.id, type: SIDEBAR_PREF, title: 'Sidebar', state: 'open', audience: [r.accountId], data: { ...data }, ownerId: r.accountId, deleted: !!r.discardedAt });
}

export const sidebarCommands = {
  'messenger.sidebar.arrange': defineCommand({
    input: inputs.sidebarArrange,
    description: 'Arrange your Messages sidebar: the starred conversations and the order of your channels',
    action: 'sidebar.arrange',
    ai: false,
    handler: async (ctx, i) => {
      const [prev] = await ctx.db.select().from(sidebarPref).where(eq(sidebarPref.accountId, ctx.actorId));
      const values = {
        starred: uniq(i.starred ?? prev?.starred ?? []),
        channelOrder: uniq(i.channelOrder ?? prev?.channelOrder ?? []),
        updatedAt: new Date().toISOString(),
        discardedAt: null,
      };
      const [r] = prev
        ? await ctx.db.update(sidebarPref).set(values).where(eq(sidebarPref.id, prev.id)).returning()
        : await ctx.db.insert(sidebarPref).values({ id: i.id ?? randomUUID(), tenantId: ctx.tenantId, accountId: ctx.actorId, ...values }).returning();
      publish(ctx, r!);
      return { id: r!.id };
    },
  }),

  'messenger.sidebar.discard': defineCommand({
    input: inputs.channelId,
    description: 'Undo of a first arrangement: the sidebar is arranged by default again',
    action: 'channel.revert',
    ai: false,
    handler: async (ctx, i) => {
      if (ctx.source !== 'undo') throw new KolesError('forbidden', 'only an undo discards an arrangement');
      const [r] = await ctx.db.update(sidebarPref).set({ discardedAt: new Date().toISOString() }).where(eq(sidebarPref.id, i.id)).returning();
      if (r) publish(ctx, r);
      return { id: i.id };
    },
  }),
};
