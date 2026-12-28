/**
 * tasks.baseline.* (L5c, “Keep the plan” of the Gantt; prototype tasks/Gantt.tsx keepBaseline / forgetBaseline): the
 * dates of the tasks of a project or a saved view as they are now, drawn under the bars later with how far each task
 * slipped. Rights — as a project's settings (`project.update`); who sees it — whoever sees its project / view. The
 * server reads the dates itself (the client only names the tasks) and keeps only tasks every person of the baseline's
 * audience sees: a baseline never widens rights. One live baseline per scope: `take` replaces the old one (soft
 * delete, then insert — the undo deletes the new one first, then brings the old one back).
 */
import { randomUUID } from 'node:crypto';
import { and, eq, isNull, ne } from 'drizzle-orm';
import { defineCommand, type CommandContext } from '@koles/core';
import { baseline } from '../schema.ts';
import { inputs, type BaselineData, type TaskData } from '../shared.ts';
import { baselineAudience, baselineIdsOf, notFound, nowIso, Publisher, taskSnapshots } from '../repo.ts';

type Ctx = CommandContext;

/** The scope's project / saved view must exist and be visible to the actor (`getEntity` checks the audience). */
async function checkScope(ctx: Ctx, scope: string) {
  const [kind, id] = scope.split(':') as ['project' | 'view', string];
  const e = await ctx.getEntity(id);
  if (!e || e.type !== `tasks.${kind}`) throw notFound(kind === 'project' ? 'project' : 'view');
  return { kind, id };
}

/** Everyone who sees the baseline also sees the task (null = the whole space). */
const covers = (task: string[] | null, base: string[] | null) => task === null || (base !== null && base.every((p) => task.includes(p)));
const sees = (audience: string[] | null, who: string) => audience === null || audience.includes(who);

export const baselineCommands = {
  'tasks.baseline.take': defineCommand({
    input: inputs.baselineTake,
    description: 'Keep the plan: the dates (When, Deadline) of the given tasks of a project or a saved view as they are now; replaces its earlier baseline',
    action: 'project.update',
    effect: 'write',
    handler: async (ctx, i) => {
      const { kind, id: scopeId } = await checkScope(ctx, i.scope);
      const audience = await baselineAudience(ctx.db, i.scope, ctx.actorId);
      const snaps = await taskSnapshots(ctx.db, [...new Set(i.taskIds)]);
      const dates: BaselineData['dates'] = {};
      for (const [taskId, s] of snaps) {
        const d = s.data as unknown as TaskData;
        if (s.deleted || !sees(s.audience, ctx.actorId) || !covers(s.audience, audience)) continue;
        if (kind === 'project' && d.projectId !== scopeId) continue;
        if (d.startOn || d.dueOn) dates[taskId] = [d.startOn, d.dueOn];
      }
      const pub = new Publisher(ctx);
      const old = await baselineIdsOf(ctx.db, i.scope);
      if (old.length) {
        await ctx.db.update(baseline).set({ deletedAt: nowIso() }).where(and(eq(baseline.scope, i.scope), isNull(baseline.deletedAt)));
        pub.baseline(...old); // marked first: the undo deletes the new one before it brings these back
      }
      const id = i.id ?? randomUUID();
      await ctx.db.insert(baseline).values({ id, tenantId: ctx.tenantId, scope: i.scope, takenBy: ctx.actorId, dates });
      await pub.baseline(id).flush();
      return { id, tasks: Object.keys(dates).length };
    },
  }),

  'tasks.baseline.delete': defineCommand({
    input: inputs.byId,
    description: 'Forget a kept plan (baseline) of a project or a saved view',
    action: 'project.update',
    effect: 'destructive',
    target: (i) => i.id,
    handler: async (ctx, i) => {
      const [b] = await ctx.db.select().from(baseline).where(eq(baseline.id, i.id));
      if (!b || b.deletedAt) throw notFound('baseline');
      await ctx.db.update(baseline).set({ deletedAt: nowIso() }).where(eq(baseline.id, b.id));
      await new Publisher(ctx).baseline(b.id).flush();
      return { id: b.id };
    },
  }),

  'tasks.baseline.restore': defineCommand({
    input: inputs.byId,
    description: 'Bring a forgotten baseline back (it replaces a newer one of the same scope)',
    action: 'project.update',
    effect: 'write',
    ai: false,
    handler: async (ctx, i) => {
      const [b] = await ctx.db.select().from(baseline).where(eq(baseline.id, i.id));
      if (!b) throw notFound('baseline');
      await checkScope(ctx, b.scope);
      const pub = new Publisher(ctx);
      if (b.deletedAt) {
        // one live per scope: a newer one taken meanwhile goes (and comes back with the undo of this)
        const newer = (await baselineIdsOf(ctx.db, b.scope)).filter((x) => x !== b.id);
        if (newer.length) {
          await ctx.db.update(baseline).set({ deletedAt: nowIso() }).where(and(eq(baseline.scope, b.scope), isNull(baseline.deletedAt), ne(baseline.id, b.id)));
          pub.baseline(...newer);
        }
        await ctx.db.update(baseline).set({ deletedAt: null }).where(eq(baseline.id, b.id));
      }
      await pub.baseline(b.id).flush();
      return { id: b.id };
    },
  }),
};

