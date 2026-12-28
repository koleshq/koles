/**
 * Channels and DMs (plan § M1, ADR 0018 §2): a channel is this module's object; its messages are the core discussion it
 * sets up (`ctx.discussion.create`), whose audience it keeps equal to the channel's (`repo.ts#applyAudience`). Every change
 * is undoable (ADR 0016 §4): creation → `messenger.channel.discard` (and the core archives the discussion), everything else
 * → `messenger.channel.revert` to the earlier snapshot.
 */
import { randomUUID } from 'node:crypto';
import { and, eq, isNull, ne } from 'drizzle-orm';
import { defineCommand, KolesError, type CommandContext } from '@koles/core';
import { channel } from '../schema.ts';
import { addMembers, assertManage, audienceOf, channelTitle, isManager, loadChannel, publishChannel, refresh, removeMembers, type ChannelRow } from '../repo.ts';
import { dmKey, inputs } from '../shared.ts';

async function nameFree(ctx: CommandContext, name: string, except?: string) {
  const [taken] = await ctx.db
    .select({ id: channel.id })
    .from(channel)
    .where(and(eq(channel.kind, 'channel'), eq(channel.name, name), isNull(channel.discardedAt), except ? ne(channel.id, except) : undefined));
  if (taken) throw new KolesError('conflict', `#${name} exists already`);
}

/** A new conversation: its discussion (audience = the channel's), its row, its members and their read states. */
async function open(ctx: CommandContext, c: { id?: string; discussionId?: string; kind: 'channel' | 'dm'; name: string | null; topic: string; isPrivate: boolean; mode: 'threads' | 'chat'; memberIds: string[]; dmKey: string | null }) {
  const id = c.id ?? randomUUID();
  const memberIds = [...new Set([ctx.actorId, ...c.memberIds])].toSorted();
  const audience = audienceOf(c, memberIds);
  const title = channelTitle({ kind: c.kind, name: c.name });
  // the core checks that everyone in the audience is in the space (a stranger → bad_input)
  const { id: discussionId } = await ctx.discussion.create({ id: c.discussionId, title, audience });
  const [row] = await ctx.db
    .insert(channel)
    .values({ id, tenantId: ctx.tenantId, kind: c.kind, name: c.name, topic: c.topic, isPrivate: c.isPrivate, mode: c.mode, discussionId, dmKey: c.dmKey, createdBy: ctx.actorId })
    .returning();
  await addMembers(ctx, id, memberIds, []);
  publishChannel(ctx, row!, memberIds, audience);
  return { id, discussionId };
}

/** The channel as the command changes it, then settled and published. */
async function change(ctx: CommandContext, id: string, fn: (row: ChannelRow, memberIds: string[]) => Promise<{ set?: Partial<ChannelRow>; memberIds?: string[] }>) {
  const { row, memberIds } = await loadChannel(ctx, id);
  const out = await fn(row, memberIds);
  let next: ChannelRow = row;
  if (out.set && Object.keys(out.set).length) next = (await ctx.db.update(channel).set(out.set).where(eq(channel.id, id)).returning())[0] ?? row;
  const a = await refresh(ctx, next, out.memberIds ?? memberIds);
  return { id, memberIds: a.memberIds };
}

const notDm = (row: ChannelRow, what: string) => {
  if (row.kind === 'dm') throw new KolesError('bad_input', `a direct message has no ${what}`);
};
const live = (row: ChannelRow) => {
  if (row.archivedAt) throw new KolesError('conflict', `#${row.name} is archived — restore it first`);
};

export const channelCommands = {
  'messenger.channel.create': defineCommand({
    input: inputs.channelCreate,
    description: 'Create a channel: public (everyone in the space but guests sees it) or private (only its members). Modes: threads (default) or chat',
    action: 'channel.create',
    effect: 'write',
    handler: async (ctx, i) => {
      await nameFree(ctx, i.name);
      return open(ctx, { id: i.id, discussionId: i.discussionId, kind: 'channel', name: i.name, topic: i.topic?.trim() ?? '', isPrivate: !!i.isPrivate, mode: i.mode ?? 'threads', memberIds: i.memberIds ?? [], dmKey: null });
    },
  }),

  'messenger.dm.open': defineCommand({
    input: inputs.dmOpen,
    description: 'Open the direct message with these people (1:1 or a group) — the existing one, or a new one',
    action: 'dm.open',
    effect: 'write',
    handler: async (ctx, i) => {
      const people = [...new Set([ctx.actorId, ...i.memberIds])];
      if (people.length < 2) throw new KolesError('bad_input', 'a direct message is with someone else');
      const key = dmKey(people);
      const [found] = await ctx.db.select().from(channel).where(and(eq(channel.kind, 'dm'), eq(channel.dmKey, key), isNull(channel.discardedAt)));
      if (found) return { id: found.id, discussionId: found.discussionId, existed: true };
      return { ...(await open(ctx, { id: i.id, discussionId: i.discussionId, kind: 'dm', name: null, topic: '', isPrivate: true, mode: 'chat', memberIds: people, dmKey: key })), existed: false };
    },
  }),

  'messenger.channel.update': defineCommand({
    input: inputs.channelUpdate,
    description: 'Rename a channel or change its topic line (its members or an admin)',
    action: 'channel.update',
    effect: 'write',
    target: (i) => i.id,
    handler: async (ctx, i) =>
      change(ctx, i.id, async (row, members) => {
        notDm(row, 'name');
        assertManage(ctx, members, 'change it');
        if (i.name !== undefined && i.name !== row.name) await nameFree(ctx, i.name, row.id);
        return { set: { ...(i.name !== undefined ? { name: i.name } : {}), ...(i.topic !== undefined ? { topic: i.topic.trim() } : {}) } };
      }),
  }),

  'messenger.channel.setMode': defineCommand({
    input: inputs.setMode,
    description: 'Switch a channel between threads (every post starts a topic) and chat (a flat feed); no message is lost either way',
    action: 'channel.update',
    effect: 'write',
    target: (i) => i.id,
    handler: async (ctx, i) =>
      change(ctx, i.id, async (row, members) => {
        notDm(row, 'mode — it is always chat');
        assertManage(ctx, members, 'switch its mode');
        return { set: { mode: i.mode } };
      }),
  }),

  'messenger.channel.archive': defineCommand({
    input: inputs.channelId,
    description: 'Archive a channel: it leaves the sidebars and becomes read-only — its history stays readable, nobody writes, edits or reacts in it (ADR 0019 §2); messenger.channel.restore opens it again',
    action: 'channel.update',
    effect: 'write',
    target: (i) => i.id,
    handler: async (ctx, i) =>
      change(ctx, i.id, async (row) => {
        notDm(row, 'archive');
        if (row.createdBy !== ctx.actorId && !isManager(ctx.role)) throw new KolesError('forbidden', 'only who created it or an admin archives a channel');
        return row.archivedAt ? {} : { set: { archivedAt: new Date().toISOString() } };
      }),
  }),

  'messenger.channel.restore': defineCommand({
    input: inputs.channelId,
    description: 'Bring an archived channel back: people write in it again',
    action: 'channel.update',
    effect: 'write',
    target: (i) => i.id,
    handler: async (ctx, i) =>
      change(ctx, i.id, async (row) => {
        if (row.createdBy !== ctx.actorId && !isManager(ctx.role)) throw new KolesError('forbidden', 'only who created it or an admin restores a channel');
        return row.archivedAt ? { set: { archivedAt: null } } : {};
      }),
  }),

  'messenger.channel.join': defineCommand({
    input: inputs.channelId,
    description: 'Join a public channel',
    action: 'channel.join',
    effect: 'write',
    target: (i) => i.id,
    handler: async (ctx, i) =>
      change(ctx, i.id, async (row, members) => {
        notDm(row, 'joining');
        live(row);
        if (row.isPrivate && !members.includes(ctx.actorId)) throw new KolesError('forbidden', 'a private channel is joined by invitation');
        await addMembers(ctx, row.id, [ctx.actorId], members);
        return { memberIds: [...new Set([...members, ctx.actorId])] };
      }),
  }),

  'messenger.channel.leave': defineCommand({
    input: inputs.channelId,
    description: 'Leave a channel or a group DM (a private one is then no longer seen)',
    action: 'channel.leave',
    effect: 'write',
    target: (i) => i.id,
    handler: async (ctx, i) =>
      change(ctx, i.id, async (row, members) => {
        if (row.kind === 'dm' && members.length <= 2) throw new KolesError('bad_input', 'a 1:1 direct message cannot be left');
        if (!members.includes(ctx.actorId)) return {};
        await removeMembers(ctx, row.id, [ctx.actorId]);
        return { memberIds: members.filter((x) => x !== ctx.actorId) };
      }),
  }),

  'messenger.member.add': defineCommand({
    input: inputs.member,
    description: 'Add a person of the space to a channel (a guest sees only the channels they are added to)',
    action: 'channel.invite',
    effect: 'write',
    target: (i) => i.id,
    handler: async (ctx, i) =>
      change(ctx, i.id, async (row, members) => {
        notDm(row, 'members to add — open a new DM');
        live(row);
        assertManage(ctx, members, 'add people');
        await addMembers(ctx, row.id, [i.accountId], members);
        return { memberIds: [...new Set([...members, i.accountId])] };
      }),
  }),

  'messenger.member.remove': defineCommand({
    input: inputs.member,
    description: 'Remove a person from a channel',
    action: 'channel.invite',
    effect: 'write',
    target: (i) => i.id,
    handler: async (ctx, i) =>
      change(ctx, i.id, async (row, members) => {
        notDm(row, 'members to remove');
        assertManage(ctx, members, 'remove people');
        if (!members.includes(i.accountId)) return {};
        await removeMembers(ctx, row.id, [i.accountId]);
        return { memberIds: members.filter((x) => x !== i.accountId) };
      }),
  }),

  /* ---------------------------------------------------------------- undo (ADR 0016 §4): never from a person or the AI */

  'messenger.channel.revert': defineCommand({
    input: inputs.channelRevert,
    description: 'Undo: put a channel back as it was (name, topic, privacy, mode, members, archive)',
    action: 'channel.revert',
    effect: 'write',
    sources: ['undo'],
    ai: false,
    handler: async (ctx, i) => {
      const { row, memberIds } = await loadChannel(ctx, i.id);
      if (row.kind === 'channel' && i.name && i.name !== row.name) await nameFree(ctx, i.name, row.id);
      const [next] = await ctx.db
        .update(channel)
        .set({ name: row.kind === 'dm' ? null : i.name, topic: i.topic, isPrivate: i.isPrivate || row.kind === 'dm', mode: row.kind === 'dm' ? 'chat' : i.mode, archivedAt: i.archived ? (row.archivedAt ?? new Date().toISOString()) : null })
        .where(eq(channel.id, row.id))
        .returning();
      await removeMembers(ctx, row.id, memberIds.filter((x) => !i.memberIds.includes(x)));
      await addMembers(ctx, row.id, i.memberIds, memberIds, false);
      await refresh(ctx, next!, [...i.memberIds].toSorted());
      return { id: row.id };
    },
  }),

  'messenger.channel.discard': defineCommand({
    input: inputs.channelId,
    description: 'Undo of a creation: the channel is gone (its discussion is archived by the same undo)',
    action: 'channel.revert',
    effect: 'destructive',
    sources: ['undo'],
    ai: false,
    handler: async (ctx, i) => {
      const { row, memberIds } = await loadChannel(ctx, i.id);
      const [next] = await ctx.db.update(channel).set({ discardedAt: new Date().toISOString() }).where(eq(channel.id, row.id)).returning();
      publishChannel(ctx, next!, memberIds, memberIds);
      return { id: row.id };
    },
  }),
};
