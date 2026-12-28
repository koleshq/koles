/**
 * tasks.view.* — a saved view is an object (ADR 0013 §3, grill V6): scope + filter + layout + grouping + sorting (+ board
 * options). Personal, or shared with a project — sharing needs `view.share` (owner / admin / member of the space; a
 * guest keeps personal views) and a project the actor sees, i.e. its member when it is private. A view never widens
 * rights: it is only a query, each person sees in it what they may see.
 */
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { defineCommand, type CommandContext } from '@koles/core';
import { taskView } from '../schema.ts';
import { inputs } from '../shared.ts';
import { baselineIdsOf, forbidden, notFound, nowIso, Publisher } from '../repo.ts';

type Ctx = CommandContext;

async function viewRow(ctx: Ctx, id: string, deleted = false) {
  const [v] = await ctx.db.select().from(taskView).where(eq(taskView.id, id));
  if (!v || (!deleted && v.deletedAt)) throw notFound('view');
  return v;
}

/** Sharing with a project: the right to share, and a live project the actor sees. */
async function checkShare(ctx: Ctx, projectId: string | null | undefined) {
  if (!projectId) return;
  if (!ctx.can('view.share')) throw forbidden('only owners, admins and members share a view with a project');
  const p = await ctx.getEntity(projectId);
  if (!p || p.type !== 'tasks.project') throw notFound('project');
}

/** Its owner changes a view; a shared one — anyone who sees it and may share views. */
function mayChange(ctx: Ctx, v: { ownerId: string; sharedProjectId: string | null }) {
  if (v.ownerId === ctx.actorId) return;
  if (v.sharedProjectId && ctx.can('view.share')) return;
  throw forbidden('only its owner changes this view');
}

export const viewCommands = {
  'tasks.view.create': defineCommand({
    input: inputs.viewCreate,
    description: 'Save a view of tasks: scope, filter, layout, grouping and sorting; optionally shared with a project',
    action: 'view.manage',
    effect: 'write',
    handler: async (ctx, i) => {
      await checkShare(ctx, i.sharedProjectId);
      const id = i.id ?? randomUUID();
      await ctx.db.insert(taskView).values({
        id,
        tenantId: ctx.tenantId,
        ownerId: ctx.actorId,
        sharedProjectId: i.sharedProjectId ?? null,
        name: i.name,
        scope: i.scope,
        layout: i.layout,
        query: i.query,
        groupBy: i.groupBy,
        sortBy: i.sortBy,
        board: i.board ?? null,
        cycleBoard: i.cycleBoard ?? null,
      });
      await new Publisher(ctx).view(id).flush();
      return { id };
    },
  }),

  'tasks.view.update': defineCommand({
    input: inputs.viewUpdate,
    description: 'Change a saved view (name, scope, filter, layout, grouping, sorting, board options, sharing)',
    action: 'view.manage',
    effect: 'write',
    target: (i) => i.id,
    handler: async (ctx, i) => {
      const v = await viewRow(ctx, i.id);
      mayChange(ctx, v);
      if (i.sharedProjectId !== undefined && i.sharedProjectId !== v.sharedProjectId) {
        if (v.ownerId !== ctx.actorId && ctx.source !== 'undo') throw forbidden('only its owner shares or unshares a view');
        await checkShare(ctx, i.sharedProjectId);
      }
      const set = {
        ...(i.name !== undefined && { name: i.name }),
        ...(i.scope !== undefined && { scope: i.scope }),
        ...(i.layout !== undefined && { layout: i.layout }),
        ...(i.query !== undefined && { query: i.query }),
        ...(i.groupBy !== undefined && { groupBy: i.groupBy }),
        ...(i.sortBy !== undefined && { sortBy: i.sortBy }),
        ...(i.board !== undefined && { board: i.board }),
        ...(i.cycleBoard !== undefined && { cycleBoard: i.cycleBoard }),
        ...(i.sharedProjectId !== undefined && { sharedProjectId: i.sharedProjectId }),
      };
      if (Object.keys(set).length) await ctx.db.update(taskView).set(set).where(eq(taskView.id, v.id));
      const pub = new Publisher(ctx).view(v.id);
      // the view's kept plan is seen by whoever sees the view
      if (i.sharedProjectId !== undefined && i.sharedProjectId !== v.sharedProjectId) pub.baseline(...(await baselineIdsOf(ctx.db, `view:${v.id}`)));
      await pub.flush();
      return { id: v.id };
    },
  }),

  'tasks.view.delete': defineCommand({
    input: inputs.byId,
    description: 'Delete a saved view',
    action: 'view.manage',
    effect: 'destructive',
    target: (i) => i.id,
    handler: async (ctx, i) => {
      const v = await viewRow(ctx, i.id);
      mayChange(ctx, v);
      await ctx.db.update(taskView).set({ deletedAt: nowIso() }).where(eq(taskView.id, v.id));
      await new Publisher(ctx).view(v.id).flush();
      return { id: v.id };
    },
  }),

  'tasks.view.restore': defineCommand({
    input: inputs.byId,
    description: 'Bring a deleted saved view back',
    action: 'view.manage',
    effect: 'write',
    ai: false,
    handler: async (ctx, i) => {
      const v = await viewRow(ctx, i.id, true);
      if (v.ownerId !== ctx.actorId && !(v.sharedProjectId && ctx.can('view.share') && (await ctx.getEntity(v.sharedProjectId)))) throw notFound('view');
      if (v.deletedAt) await ctx.db.update(taskView).set({ deletedAt: null }).where(eq(taskView.id, v.id));
      await new Publisher(ctx).view(v.id).flush();
      return { id: v.id };
    },
  }),
};
