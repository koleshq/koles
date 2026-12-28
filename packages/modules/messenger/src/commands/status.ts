/**
 * A person's status line (D30, mod-messenger-ux «статус», prototype `Person.status`): text, emoji, an end, and whether it
 * says they are out of office (M4) — shown in their profile, in the header of a DM with them, next to their avatar in feeds
 * and in the sidebar. The messenger owns it (`member_status`).
 *
 *   set      the person's own (every role): a line, an emoji, `until`, `away`; empty and not away — cleared. Undoable.
 *   expire   the job `status-expire` (every minute, the system actor): a line whose `until` has come is cleared, live.
 */
import { randomUUID } from 'node:crypto';
import { and, eq, isNull, lte, sql } from 'drizzle-orm';
import { defineCommand, KolesError, type CommandContext } from '@koles/core';
import { memberStatus } from '../schema.ts';
import { AWAY_TEXT, inputs, STATUS, type StatusData } from '../shared.ts';

type StatusRow = typeof memberStatus.$inferSelect;
const iso = (s: string | null) => (s ? new Date(s).toISOString() : null);
const CLEARED = { emoji: '', text: '', until: null, away: false };

export function statusData(s: StatusRow): StatusData {
  return { accountId: s.accountId, emoji: s.emoji, text: s.text, until: iso(s.until), away: s.away, updatedAt: iso(s.updatedAt)! };
}

function publishStatus(ctx: CommandContext, s: StatusRow) {
  // seen by everyone of the space (a guest too — they write to the person as well); owned by the person
  ctx.entity({ id: s.id, type: STATUS, title: s.text || (s.away ? AWAY_TEXT : 'Status'), state: 'open', audience: null, data: { ...statusData(s) }, ownerId: s.accountId, deleted: !!s.discardedAt });
}

type Values = Pick<StatusRow, 'emoji' | 'text' | 'until' | 'away'>;

/** Write one person's line (a row per person, created on the first) and publish it. */
async function write(ctx: CommandContext, accountId: string, v: Values, id?: string) {
  const values = { ...v, updatedAt: new Date().toISOString(), discardedAt: null };
  const [prev] = await ctx.db.select().from(memberStatus).where(eq(memberStatus.accountId, accountId));
  const [s] = prev
    ? await ctx.db.update(memberStatus).set(values).where(eq(memberStatus.id, prev.id)).returning()
    : await ctx.db.insert(memberStatus).values({ id: id ?? randomUUID(), tenantId: ctx.tenantId, accountId, ...values }).returning();
  publishStatus(ctx, s!);
  return s!;
}

const future = (until: string | null | undefined) => {
  if (until && Date.parse(until) <= Date.now()) throw new KolesError('bad_input', 'that time has passed — pick a later one');
  return until ? new Date(until).toISOString() : null;
};

export const statusCommands = {
  'messenger.status.set': defineCommand({
    input: inputs.statusSet,
    description: 'Set your status line (“In a workshop”, out of office until a date); an empty text that is not away clears it',
    action: 'status.set',
    handler: async (ctx, i) => {
      const text = i.text.trim();
      const away = !!i.away;
      const v: Values = !text && !away ? CLEARED : { emoji: i.emoji?.trim() ?? '', text, until: future(i.until), away };
      const s = await write(ctx, ctx.actorId, v, i.id);
      return { id: s.id };
    },
  }),

  'messenger.status.expire': defineCommand({
    input: inputs.none,
    description: 'Clear every status line whose end has come (job status-expire)',
    system: true,
    ai: false,
    handler: async (ctx) => {
      const done = await ctx.db
        .update(memberStatus)
        .set({ ...CLEARED, updatedAt: new Date().toISOString() })
        .where(and(isNull(memberStatus.discardedAt), lte(memberStatus.until, sql`now()`)))
        .returning();
      for (const s of done) publishStatus(ctx, s);
      return { cleared: done.length };
    },
  }),

  'messenger.status.revert': defineCommand({
    input: inputs.statusRevert,
    description: 'Undo: a status line back as it was',
    action: 'channel.revert',
    ai: false,
    handler: async (ctx, i) => {
      if (ctx.source !== 'undo') throw new KolesError('forbidden', 'only an undo reverts a status');
      const [s] = await ctx.db
        .update(memberStatus)
        .set({ emoji: i.emoji, text: i.text, until: i.until, away: i.away ?? false, updatedAt: i.updatedAt ?? new Date().toISOString() })
        .where(eq(memberStatus.id, i.id))
        .returning();
      if (!s) throw new KolesError('not_found', 'status not found');
      publishStatus(ctx, s);
      return { id: s.id };
    },
  }),

  'messenger.status.discard': defineCommand({
    input: inputs.channelId,
    description: 'Undo of a first status line: it is gone',
    action: 'channel.revert',
    ai: false,
    handler: async (ctx, i) => {
      if (ctx.source !== 'undo') throw new KolesError('forbidden', 'only an undo discards a status');
      const [s] = await ctx.db.update(memberStatus).set({ discardedAt: new Date().toISOString() }).where(eq(memberStatus.id, i.id)).returning();
      if (s) publishStatus(ctx, s);
      return { id: i.id };
    },
  }),
};
