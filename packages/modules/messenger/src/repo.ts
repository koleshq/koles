/**
 * messenger — reading its tables and publishing its objects to the graph (golden rule: every channel, read state, topic
 * title and status is an entity of the core registry; the messages are the core's). Only commands call these.
 */
import { randomUUID } from 'node:crypto';
import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { AUDIENCE_MEMBERS, KolesError, type CommandContext } from '@koles/core';
import { channel, channelMember, readState } from './schema.ts';
import { CHANNEL, READ_STATE, channelAudience, type ChannelData, type ReadStateData } from './shared.ts';

type Db = CommandContext['db'];
export type ChannelRow = typeof channel.$inferSelect;
export type ReadRow = typeof readState.$inferSelect;

export async function rows<T>(db: Db, q: SQL): Promise<T[]> {
  return (await db.execute(q)).rows as T[];
}

const iso = (s: string | null) => (s ? new Date(s).toISOString() : null);
const MANAGERS = new Set(['owner', 'admin']);

/** A live (not discarded) channel with its members; `not_found` otherwise. */
export async function loadChannel(ctx: CommandContext, id: string): Promise<{ row: ChannelRow; memberIds: string[] }> {
  const [row] = await ctx.db.select().from(channel).where(and(eq(channel.id, id), isNull(channel.discardedAt)));
  if (!row) throw new KolesError('not_found', 'channel not found');
  return { row, memberIds: await membersOf(ctx, id) };
}

export async function membersOf(ctx: CommandContext, channelId: string): Promise<string[]> {
  const list = await ctx.db.select({ id: channelMember.accountId }).from(channelMember).where(eq(channelMember.channelId, channelId));
  return list.map((r) => r.id).toSorted();
}

/** The actor may change this channel: a member of it (not a guest), or an owner/admin of the space (`channel.manage`). */
export function mayManage(ctx: CommandContext, memberIds: readonly string[]) {
  return ctx.can('channel.manage') || (ctx.role !== 'guest' && memberIds.includes(ctx.actorId));
}

export function assertManage(ctx: CommandContext, memberIds: readonly string[], what: string) {
  if (!mayManage(ctx, memberIds)) throw new KolesError('forbidden', `only its members or an admin may ${what}`);
}

export function channelData(row: ChannelRow, memberIds: readonly string[]): ChannelData {
  return {
    kind: row.kind,
    name: row.name,
    topic: row.topic,
    isPrivate: row.isPrivate,
    mode: row.mode,
    discussionId: row.discussionId,
    memberIds: [...memberIds].toSorted(),
    createdBy: row.createdBy,
    createdAt: iso(row.createdAt)!,
    archived: !!row.archivedAt,
  };
}

export const channelTitle = (row: Pick<ChannelRow, 'kind' | 'name'>) => (row.kind === 'dm' ? 'Direct message' : `#${row.name}`);

/** The channel's audience (D41, ADR 0019 §3): a public one — the core's members marker and its members. */
export const audienceOf = (row: Pick<ChannelRow, 'kind' | 'isPrivate'>, memberIds: readonly string[]) => channelAudience({ kind: row.kind, isPrivate: row.isPrivate, memberIds }, AUDIENCE_MEMBERS);

/**
 * Who sees the channel — and so its discussion and every message of it (ADR 0018 §1–2: the messages' root of visibility is
 * the discussion, their rows are never rewritten). A public channel is seen by every member who is not a guest through the
 * core's members marker (ADR 0019 §1): a newcomer, a guest made a member see it at once, and no role change writes here. A
 * person the space no longer has (left, removed) cannot be in an audience: the core refuses such a list (`strangers`) —
 * they leave the channel, and the write is retried.
 */
export async function applyAudience(ctx: CommandContext, row: ChannelRow, memberIds: string[]): Promise<{ audience: string[]; memberIds: string[] }> {
  let members = memberIds;
  for (let i = 0; i < 3; i++) {
    const audience = audienceOf(row, members);
    try {
      await ctx.discussion.setAudience(row.discussionId, audience);
      return { audience, memberIds: members };
    } catch (e) {
      const strangers = e instanceof KolesError && e.code === 'bad_input' ? ((e.details as { strangers?: string[] } | undefined)?.strangers ?? []) : [];
      if (!strangers.length) throw e;
      await forget(ctx, strangers);
      members = members.filter((x) => !strangers.includes(x));
    }
  }
  throw new KolesError('conflict', 'the audience of this channel could not be settled');
}

/** People the space no longer has: out of every channel (their read states stay as history). */
export async function forget(ctx: CommandContext, ids: string[]) {
  await ctx.db.delete(channelMember).where(sql`${channelMember.accountId} = any(${sql`${sql.param(ids)}::uuid[]`})`);
}

/** Register the channel in the graph (its audience is its discussion's). */
export function publishChannel(ctx: CommandContext, row: ChannelRow, memberIds: string[], audience: string[]) {
  ctx.entity({
    id: row.id,
    type: CHANNEL,
    title: channelTitle(row),
    state: row.archivedAt ? 'archived' : 'open',
    audience,
    data: { ...channelData(row, memberIds) },
    ownerId: row.kind === 'dm' ? null : row.createdBy,
    deleted: !!row.discardedAt,
  });
}

/**
 * Settle the audience and publish — after any change of members, privacy, name or state. The discussion follows the channel:
 * its title is the channel's, and an archived channel's discussion is read-only (ADR 0019 §2: its history stays readable,
 * the core refuses a new message, an edit or a reaction until the channel is restored) — never archived (that would hide
 * the history; a channel archived before 0019 gets its discussion back on its next change). `ctx.discussion.update`, a
 * no-op when nothing changed.
 */
export async function refresh(ctx: CommandContext, row: ChannelRow, memberIds: string[]) {
  await ctx.discussion.update(row.discussionId, { title: channelTitle(row), archived: false, readOnly: !!row.archivedAt });
  const a = await applyAudience(ctx, row, memberIds);
  publishChannel(ctx, row, a.memberIds, a.audience);
  return a;
}

export function readData(r: ReadRow): ReadStateData {
  return {
    channelId: r.channelId,
    accountId: r.accountId,
    lastReadAt: iso(r.lastReadAt)!,
    unreadTop: r.unreadTop,
    unreadAll: r.unreadAll,
    topics: r.topics,
    createdAt: iso(r.createdAt)!,
  };
}

export function publishRead(ctx: CommandContext, r: ReadRow, deleted = false) {
  ctx.entity({ id: r.id, type: READ_STATE, title: 'Read state', state: 'open', audience: [r.accountId], data: { ...readData(r) }, ownerId: r.accountId, deleted });
}

/**
 * A person's read state of a channel, read from now on (a new member starts with nothing unread): created when missing,
 * reset when `reset` (joining again) — published either way.
 */
export async function startReading(ctx: CommandContext, channelId: string, accountId: string, reset = false) {
  const [prev] = await ctx.db.select().from(readState).where(and(eq(readState.channelId, channelId), eq(readState.accountId, accountId)));
  if (prev && !reset) return prev;
  const now = new Date().toISOString();
  const [r] = prev
    ? await ctx.db.update(readState).set({ lastReadAt: now, unreadTop: 0, unreadAll: 0, topics: {} }).where(eq(readState.id, prev.id)).returning()
    : await ctx.db.insert(readState).values({ id: randomUUID(), tenantId: ctx.tenantId, channelId, accountId, lastReadAt: now }).returning();
  publishRead(ctx, r!);
  return r!;
}

/**
 * Put people into a channel (members who are there already are skipped). Their reading starts now (`reset`: a person who
 * comes back starts from now too); an undo that puts them back keeps the read state they had (`reset: false`).
 */
export async function addMembers(ctx: CommandContext, channelId: string, ids: readonly string[], present: readonly string[], reset = true) {
  const fresh = [...new Set(ids)].filter((x) => !present.includes(x));
  if (!fresh.length) return [];
  await ctx.db.insert(channelMember).values(fresh.map((accountId) => ({ tenantId: ctx.tenantId, channelId, accountId, addedBy: ctx.actorId })));
  for (const a of fresh) await startReading(ctx, channelId, a, reset);
  return fresh;
}

export async function removeMembers(ctx: CommandContext, channelId: string, ids: readonly string[]) {
  if (!ids.length) return;
  await ctx.db.delete(channelMember).where(and(eq(channelMember.channelId, channelId), sql`${channelMember.accountId} = any(${sql`${sql.param([...ids])}::uuid[]`})`));
}

export const isManager = (role: string | null) => !!role && MANAGERS.has(role);
