/**
 * Decisions (ADR 0010; plan § M2, D26): “decisions drown in chat” — a decision is an object of the graph, not a mark on a
 * message. Recorded from a message (its menu, or the AI's extract chip — a plan the person confirms, ADR 0018 §4) or in a
 * channel's log; active until another decision supersedes it. It is seen by whoever sees where it was made (its root of
 * visibility is the discussion it was made in — a channel's, or an object's bound one, seen through the object), it links to its
 * source message (`core.related {kind: 'source'}` — its card under the message) and its project is a relation
 * (`messenger.decision_project`), never an import of the tasks module.
 *
 * Every change is undoable (ADR 0016 §4): a recorded decision → `messenger.decision.discard` (its number stays taken), a
 * change or a supersede → `messenger.decision.revert` to the earlier snapshot; the relations of the transaction are undone
 * by the core.
 */
import { randomUUID } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { defineCommand, KolesError, type CommandContext } from '@koles/core';
import { channel, decision } from '../schema.ts';
import { rows } from '../repo.ts';
import { DECISION, DECISION_PROJECT, decisionKey, inputs, type DecisionData } from '../shared.ts';

type DecisionRow = typeof decision.$inferSelect;
const iso = (s: string | null) => (s ? new Date(s).toISOString() : null);

export function decisionData(r: DecisionRow): DecisionData {
  return {
    number: r.number,
    key: decisionKey(r.number),
    text: r.text,
    decidedBy: r.decidedBy,
    decidedAt: iso(r.decidedAt)!,
    status: r.status,
    supersededBy: r.supersededBy,
    supersedes: r.supersedes,
    sourceMessageId: r.sourceMessageId,
    discussionId: r.discussionId,
    channelId: r.channelId,
    projectId: r.projectId,
    createdBy: r.createdBy,
    createdAt: iso(r.createdAt)!,
  };
}

/** Register the decision in the graph: seen through the discussion it was made in (the core unrolls it to its root). */
function publish(ctx: CommandContext, r: DecisionRow) {
  ctx.entity({
    id: r.id,
    type: DECISION,
    title: r.text,
    state: r.status === 'active' ? 'open' : 'closed',
    audience: null,
    aclRef: r.discussionId,
    data: { ...decisionData(r) },
    deleted: !!r.discardedAt,
  });
}

/** A live decision the actor sees; `not_found` otherwise (a hidden one is not hinted at). */
async function load(ctx: CommandContext, id: string): Promise<DecisionRow> {
  const [r] = await ctx.db.select().from(decision).where(and(eq(decision.id, id), isNull(decision.discardedAt)));
  if (!r || !(await ctx.getEntity(id))) throw new KolesError('not_found', 'decision not found');
  return r;
}

/** Nothing new is written where the conversation is read-only (an archived channel, ADR 0019 §2). */
async function assertWritable(ctx: CommandContext, where: { channelId: string | null; discussionId: string | null }) {
  if (where.channelId) {
    const [c] = await ctx.db.select({ archivedAt: channel.archivedAt, name: channel.name }).from(channel).where(eq(channel.id, where.channelId));
    if (c?.archivedAt) throw new KolesError('conflict', `#${c.name ?? 'the channel'} is archived — restore it first`);
  }
  if (where.discussionId) {
    const d = await ctx.discussion.get(where.discussionId);
    if (d?.readOnly || d?.archived) throw new KolesError('conflict', 'this conversation is read-only');
  }
}

/** The project a decision goes into: an object of the graph the actor sees (the UI offers the projects of tasks). */
async function assertProject(ctx: CommandContext, projectId: string | null | undefined) {
  if (!projectId) return;
  const p = await ctx.getEntity(projectId);
  if (!p || p.module === 'messenger' || p.module === 'core') throw new KolesError('not_found', 'project not found');
}

/** The next `D-N` of the space: one at a time (a transaction-scoped lock), past every number ever given. */
async function nextNumber(ctx: CommandContext): Promise<number> {
  await ctx.db.execute(sql`select pg_advisory_xact_lock(hashtext(${`messenger.decision:${ctx.tenantId}`}))`);
  const [r] = await rows<{ n: number }>(ctx.db, sql`select coalesce(max(number), 0)::int + 1 as n from mod_messenger.decision`);
  return r!.n;
}

const undoOnly = (ctx: CommandContext, what: string) => {
  if (ctx.source !== 'undo') throw new KolesError('forbidden', `only an undo ${what}`);
};

export const decisionCommands = {
  'messenger.decision.record': defineCommand({
    input: inputs.decisionRecord,
    description:
      'Record a decision (ADR 0010): what was decided, by whom, from which message or in which channel (it gets a key, D-N); `supersedes` — an active decision it replaces. It is seen by whoever sees the conversation it was made in',
    action: 'decision.record',
    handler: async (ctx, i) => {
      const old = i.supersedes ? await load(ctx, i.supersedes) : null;
      if (old && old.status !== 'active') throw new KolesError('conflict', `${decisionKey(old.number)} is superseded already`);
      let discussionId: string | null = null;
      let channelId: string | null = i.channelId ?? null;
      let decidedAt = i.decidedAt ?? null;
      if (i.sourceMessageId) {
        const m = await ctx.getEntity(i.sourceMessageId);
        const d = m?.data as { discussionId?: string; createdAt?: string; deleted?: boolean } | undefined;
        if (!m || m.type !== 'core.message' || !d?.discussionId || d.deleted) throw new KolesError('not_found', 'message not found');
        discussionId = d.discussionId;
        decidedAt ??= d.createdAt ?? null;
        const [c] = await ctx.db.select({ id: channel.id }).from(channel).where(and(eq(channel.discussionId, discussionId), isNull(channel.discardedAt)));
        if (i.channelId && c?.id !== i.channelId) throw new KolesError('bad_input', 'the message is not in that channel');
        channelId = c?.id ?? null;
      } else if (channelId) {
        const [c] = await ctx.db.select().from(channel).where(and(eq(channel.id, channelId), isNull(channel.discardedAt)));
        if (!c || !(await ctx.getEntity(channelId))) throw new KolesError('not_found', 'channel not found');
        discussionId = c.discussionId;
      } else if (old) {
        // a replacement made where the replaced one was
        channelId = old.channelId;
        discussionId = old.discussionId;
      } else throw new KolesError('bad_input', 'a decision is made somewhere: give its message or its channel');
      await assertWritable(ctx, { channelId, discussionId });
      await assertProject(ctx, i.projectId);

      const id = i.id ?? randomUUID();
      const [r] = await ctx.db
        .insert(decision)
        .values({
          id,
          tenantId: ctx.tenantId,
          number: await nextNumber(ctx),
          text: i.text,
          decidedBy: [...new Set(i.decidedBy ?? [ctx.actorId])],
          decidedAt: decidedAt ?? new Date().toISOString(),
          supersedes: old?.id ?? null,
          sourceMessageId: i.sourceMessageId ?? null,
          discussionId,
          channelId,
          projectId: i.projectId ?? null,
          createdBy: ctx.actorId,
        })
        .returning();
      publish(ctx, r!);
      if (old) {
        const [o] = await ctx.db.update(decision).set({ status: 'superseded', supersededBy: id }).where(eq(decision.id, old.id)).returning();
        publish(ctx, o!);
      }
      // decision → its message: the right to link is the right to change the `from` end (ADR 0018 §1) — the decision's, so
      // whoever recorded it can undo the link too, whoever wrote the message
      if (i.sourceMessageId) ctx.relate({ type: 'core.related', fromId: id, toId: i.sourceMessageId, meta: { kind: 'source' } });
      if (i.projectId) ctx.relate({ type: DECISION_PROJECT, fromId: id, toId: i.projectId });
      return { id, number: r!.number, key: decisionKey(r!.number) };
    },
  }),

  'messenger.decision.update': defineCommand({
    input: inputs.decisionUpdate,
    description: 'Change a decision’s wording, who decided it or its project',
    action: 'decision.update',
    target: (i) => i.id,
    handler: async (ctx, i) => {
      const cur = await load(ctx, i.id);
      await assertWritable(ctx, cur);
      const set: Partial<DecisionRow> = {};
      if (i.text !== undefined) set.text = i.text;
      if (i.decidedBy !== undefined) set.decidedBy = [...new Set(i.decidedBy)];
      if (i.projectId !== undefined && (i.projectId ?? null) !== cur.projectId) {
        await assertProject(ctx, i.projectId);
        set.projectId = i.projectId ?? null;
        if (cur.projectId) ctx.unrelate({ type: DECISION_PROJECT, fromId: cur.id, toId: cur.projectId });
        if (i.projectId) ctx.relate({ type: DECISION_PROJECT, fromId: cur.id, toId: i.projectId });
      }
      if (!Object.keys(set).length) return { id: cur.id };
      const [r] = await ctx.db.update(decision).set(set).where(eq(decision.id, cur.id)).returning();
      publish(ctx, r!);
      return { id: cur.id };
    },
  }),

  'messenger.decision.supersede': defineCommand({
    input: inputs.decisionSupersede,
    description: 'Mark a decision superseded by another, later one (it stays in the log, struck through, with a link to its replacement)',
    action: 'decision.update',
    target: (i) => i.id,
    handler: async (ctx, i) => {
      if (i.id === i.byId) throw new KolesError('bad_input', 'a decision cannot supersede itself');
      const cur = await load(ctx, i.id);
      const by = await load(ctx, i.byId);
      await assertWritable(ctx, cur);
      if (cur.status !== 'active') throw new KolesError('conflict', `${decisionKey(cur.number)} is superseded already`);
      if (by.status !== 'active') throw new KolesError('conflict', `${decisionKey(by.number)} is superseded itself`);
      const [r] = await ctx.db.update(decision).set({ status: 'superseded', supersededBy: by.id }).where(eq(decision.id, cur.id)).returning();
      publish(ctx, r!);
      return { id: cur.id };
    },
  }),

  'messenger.decision.revert': defineCommand({
    input: inputs.decisionRevert,
    description: 'Undo: a decision back as it was',
    action: 'channel.revert',
    ai: false,
    handler: async (ctx, i) => {
      undoOnly(ctx, 'reverts a decision');
      const [cur] = await ctx.db.select().from(decision).where(and(eq(decision.id, i.id), isNull(decision.discardedAt)));
      if (!cur) throw new KolesError('not_found', 'decision not found');
      const [r] = await ctx.db
        .update(decision)
        .set({ text: i.text, decidedBy: i.decidedBy, decidedAt: i.decidedAt, status: i.status, supersededBy: i.status === 'superseded' ? i.supersededBy : null, ...(i.projectId !== undefined ? { projectId: i.projectId } : {}) })
        .where(eq(decision.id, cur.id))
        .returning();
      publish(ctx, r!);
      return { id: cur.id };
    },
  }),

  'messenger.decision.discard': defineCommand({
    input: inputs.channelId,
    description: 'Undo of a recorded decision: it is gone (its number stays taken)',
    action: 'channel.revert',
    ai: false,
    handler: async (ctx, i) => {
      undoOnly(ctx, 'discards a decision');
      const [r] = await ctx.db.update(decision).set({ discardedAt: new Date().toISOString() }).where(and(eq(decision.id, i.id), isNull(decision.discardedAt))).returning();
      if (r) publish(ctx, r);
      return { id: i.id };
    },
  }),
};
