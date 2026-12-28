/**
 * Objects (D31, mod-messenger-ux «Навигация»): the discussions of other modules' objects — a task, a cycle — that
 * are a person's, with what is unread in them. The discussion is the core's, bound to its object (ADR 0009, ADR 0018 §2);
 * the messenger keeps only one person's bookkeeping of it (`mod_messenger.object_read`, the entity `messenger.object_read`,
 * seen by that person only) — never its text, never the object's title.
 *
 *   theirs     the author of a message there, the people it mentions (the core mentions only who sees the discussion), and
 *              the object's followers — `assigneeId` / `watcherIds` of its snapshot (`shared.ts#followersOf`), read from the
 *              graph, not from its module — when they see the object.
 *   unread     `messenger.object.track`, run by the subscriber of `core.message.posted / edited / deleted / restored` of a
 *              discussion bound to an object (`subjectId`; a channel's is the read state's, `commands/reads.ts`): a message
 *              by someone else after their mark counts, a deleted one leaves, a restored one comes back; the author's own
 *              message marks the discussion read for them (they are looking at it).
 *   read       `messenger.object.read` — the person opened it (the client, `client/objects.tsx`).
 */
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { AUDIENCE_MEMBERS, defineCommand, KolesError, type CommandContext, type EntityRow } from '@koles/core';
import { objectRead } from '../schema.ts';
import { OBJECT_READ, followersOf, inputs, objectUnread, type ObjectReadData, type ObjectWhy } from '../shared.ts';

export type ObjectReadRow = typeof objectRead.$inferSelect;

const iso = (s: string | null) => (s ? new Date(s).toISOString() : null);

export function objectReadData(r: ObjectReadRow): ObjectReadData {
  return { discussionId: r.discussionId, subjectId: r.subjectId, accountId: r.accountId, why: r.why, lastReadAt: iso(r.lastReadAt), unread: r.unread, createdAt: iso(r.createdAt)! };
}

export function publishObjectRead(ctx: CommandContext, r: ObjectReadRow, deleted = false) {
  ctx.entity({ id: r.id, type: OBJECT_READ, title: 'Object discussion', state: 'open', audience: [r.accountId], data: { ...objectReadData(r) }, ownerId: r.accountId, deleted });
}

/**
 * Whether a person sees an object now — by its root of visibility's audience (ADR 0018 §1, ADR 0019 §1: null — the whole
 * space, the members marker — everyone but guests). The subscriber runs as the message's author, who sees it.
 */
async function sees(ctx: CommandContext, subject: EntityRow, accountId: string): Promise<boolean> {
  const root = subject.acl_ref ? await ctx.getEntity(subject.acl_ref) : subject;
  if (!root || root.deleted_at) return false;
  const who = await ctx.member(accountId);
  if (!who) return false;
  const a = root.audience;
  return a === null || a.includes(accountId) || (a.includes(AUDIENCE_MEMBERS) && who.role !== 'guest');
}

async function rowsOf(ctx: CommandContext, discussionId: string): Promise<ObjectReadRow[]> {
  return ctx.db.select().from(objectRead).where(eq(objectRead.discussionId, discussionId)).for('update');
}

/** Rows for the people who are not there yet (`why` — the first reason); the ones made now are returned. */
async function ensure(ctx: CommandContext, i: { discussionId: string; subjectId: string }, want: ReadonlyMap<string, ObjectWhy>, have: readonly ObjectReadRow[]) {
  const fresh = [...want].filter(([p]) => !have.some((r) => r.accountId === p));
  if (!fresh.length) return [];
  return ctx.db
    .insert(objectRead)
    .values(fresh.map(([accountId, why]) => ({ id: randomUUID(), tenantId: ctx.tenantId, discussionId: i.discussionId, subjectId: i.subjectId, accountId, why, lastReadAt: null })))
    .onConflictDoNothing()
    .returning();
}

const view = (r: ObjectReadRow) => ({ accountId: r.accountId, lastReadAt: iso(r.lastReadAt) });

export const objectCommands = {
  /**
   * The subscriber's command (never a person's or the AI's): a message of an object's discussion arrived, got new mentions,
   * went or came back — whose it is grows, and the unread counters of the others move.
   */
  'messenger.object.track': defineCommand({
    input: inputs.objectTrack,
    description: 'A message of an object’s discussion arrived, went or came back: the Objects of its people move',
    action: 'read.mark',
    ai: false,
    handler: async (ctx, i) => {
      if (ctx.source !== 'event') throw new KolesError('forbidden', 'the Objects section follows the messages themselves');
      const subject = await ctx.getEntity(i.subjectId);
      if (!subject || subject.deleted_at) return { counted: 0 };
      const have = await rowsOf(ctx, i.discussionId);
      const msg = { authorId: i.authorId, createdAt: i.createdAt };
      const want = new Map<string, ObjectWhy>();
      if (i.kind === 'posted') {
        want.set(i.authorId, 'author');
        for (const p of i.mentions) if (!want.has(p)) want.set(p, 'mention');
        for (const p of followersOf(subject.data)) if (!want.has(p) && !have.some((r) => r.accountId === p) && (await sees(ctx, subject, p))) want.set(p, 'follower');
      } else if (i.kind === 'edited') {
        for (const p of i.mentions) want.set(p, 'mention');
      }
      const made = await ensure(ctx, i, want, have);
      // an edit counts the message only for the people it has just brought in; a new, deleted or restored one — for everyone
      const touched = i.kind === 'edited' ? made : [...have, ...made];
      const by = i.kind === 'deleted' ? -1 : 1;
      let counted = 0;
      for (const r of touched) {
        let next: ObjectReadRow | undefined;
        if (r.accountId === i.authorId) {
          if (i.kind !== 'posted') continue;
          // one's own message: read up to it
          [next] = await ctx.db
            .update(objectRead)
            .set({ lastReadAt: sql`greatest(${objectRead.lastReadAt}, ${i.createdAt}::timestamptz)`, unread: 0 })
            .where(eq(objectRead.id, r.id))
            .returning();
          const same = next && next.unread === r.unread && iso(next.lastReadAt) === iso(r.lastReadAt);
          if (!next || (same && !made.includes(r))) continue;
        } else {
          if (!objectUnread(view(r), msg)) {
            if (made.includes(r)) publishObjectRead(ctx, r);
            continue;
          }
          [next] = await ctx.db
            .update(objectRead)
            .set({ unread: sql`greatest(0, ${objectRead.unread} + ${by})` })
            .where(eq(objectRead.id, r.id))
            .returning();
          if (!next) continue;
          counted++;
        }
        publishObjectRead(ctx, next);
      }
      return { counted };
    },
  }),

  'messenger.object.read': defineCommand({
    input: inputs.objectRead,
    description: 'Mark an object’s discussion read (up to now) in the Objects section',
    action: 'read.mark',
    ai: false,
    handler: async (ctx, i) => {
      const [r] = await ctx.db
        .select()
        .from(objectRead)
        .where(and(eq(objectRead.discussionId, i.discussionId), eq(objectRead.accountId, ctx.actorId)))
        .for('update');
      if (!r || (r.unread === 0 && r.lastReadAt)) return { changed: false };
      const [next] = await ctx.db.update(objectRead).set({ lastReadAt: sql`now()`, unread: 0 }).where(eq(objectRead.id, r.id)).returning();
      publishObjectRead(ctx, next!);
      return { changed: true };
    },
  }),

  /* ---------------------------------------------------------------- undo (ADR 0016 §4) */

  'messenger.object.revert': defineCommand({
    input: inputs.objectRevert,
    description: 'Undo: an object’s read mark back as it was',
    action: 'channel.revert',
    ai: false,
    handler: async (ctx, i) => {
      if (ctx.source !== 'undo') throw new KolesError('forbidden', 'only an undo reverts a read mark');
      const [next] = await ctx.db.update(objectRead).set({ lastReadAt: i.lastReadAt, unread: i.unread }).where(eq(objectRead.id, i.id)).returning();
      if (!next) throw new KolesError('not_found', 'read mark not found');
      publishObjectRead(ctx, next);
      return { id: i.id };
    },
  }),

  'messenger.object.discard': defineCommand({
    input: inputs.channelId,
    description: 'Undo of a first read mark of an object: it is gone',
    action: 'channel.revert',
    ai: false,
    handler: async (ctx, i) => {
      if (ctx.source !== 'undo') throw new KolesError('forbidden', 'only an undo discards a read mark');
      const [gone] = await ctx.db.delete(objectRead).where(eq(objectRead.id, i.id)).returning();
      if (gone) publishObjectRead(ctx, gone, true);
      return { id: i.id };
    },
  }),
};
