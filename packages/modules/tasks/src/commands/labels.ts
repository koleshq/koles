/** tasks.label.* — space-wide labels (T7): id + join table, name unique case-insensitively. */
import { randomUUID } from 'node:crypto';
import { and, eq, ne, sql } from 'drizzle-orm';
import { defineCommand, type CommandContext } from '@koles/core';
import { label } from '../schema.ts';
import { inputs } from '../shared.ts';
import { conflict, notFound, nowIso, Publisher } from '../repo.ts';

/** A stable hue from a name (prototype hueOf). */
export function hueOf(name: string) {
  let h = 7;
  const s = name.toLowerCase();
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 360;
  return h;
}

async function byName(ctx: CommandContext, name: string, except?: string) {
  const [l] = await ctx.db
    .select()
    .from(label)
    .where(and(sql`lower(${label.name}) = lower(${name})`, except ? ne(label.id, except) : undefined));
  return l;
}

/** Label ids for names: existing ones (a trashed one comes back), missing ones created. */
export async function ensureLabels(ctx: CommandContext, pub: Publisher, names: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const name of new Set(names.map((n) => n.trim()).filter(Boolean))) {
    const have = await byName(ctx, name);
    if (have) {
      if (have.deletedAt) {
        await ctx.db.update(label).set({ deletedAt: null }).where(eq(label.id, have.id));
        pub.label(have.id);
      }
      out.push(have.id);
      continue;
    }
    const id = randomUUID();
    await ctx.db.insert(label).values({ id, tenantId: ctx.tenantId, name, color: hueOf(name) });
    pub.label(id);
    out.push(id);
  }
  return out;
}

async function labelRow(ctx: CommandContext, id: string, deleted = false) {
  const [l] = await ctx.db.select().from(label).where(eq(label.id, id));
  if (!l || (!deleted && l.deletedAt)) throw notFound('label');
  return l;
}

export const labelCommands = {
  'tasks.label.create': defineCommand({
    input: inputs.labelCreate,
    description: 'Create a label of the space',
    action: 'label.manage',
    effect: 'write',
    handler: async (ctx, i) => {
      if (await byName(ctx, i.name)) throw conflict('a label with this name exists');
      const id = i.id ?? randomUUID();
      await ctx.db.insert(label).values({ id, tenantId: ctx.tenantId, name: i.name, color: i.color ?? hueOf(i.name) });
      await new Publisher(ctx).label(id).flush();
      return { id };
    },
  }),
  'tasks.label.update': defineCommand({
    input: inputs.labelUpdate,
    description: 'Rename or recolour a label',
    action: 'label.manage',
    effect: 'write',
    target: (i) => i.id,
    handler: async (ctx, i) => {
      await labelRow(ctx, i.id);
      if (i.name !== undefined && (await byName(ctx, i.name, i.id))) throw conflict('a label with this name exists');
      if (i.name !== undefined || i.color !== undefined) await ctx.db.update(label).set({ ...(i.name !== undefined && { name: i.name }), ...(i.color !== undefined && { color: i.color }) }).where(eq(label.id, i.id));
      await new Publisher(ctx).label(i.id).flush();
      return { id: i.id };
    },
  }),
  'tasks.label.delete': defineCommand({
    input: inputs.byId,
    description: 'Delete a label (tasks keep the link; restoring the label brings it back everywhere)',
    action: 'label.manage',
    effect: 'destructive',
    target: (i) => i.id,
    handler: async (ctx, i) => {
      await labelRow(ctx, i.id);
      await ctx.db.update(label).set({ deletedAt: nowIso() }).where(eq(label.id, i.id));
      await new Publisher(ctx).label(i.id).flush();
      return { id: i.id };
    },
  }),
  'tasks.label.restore': defineCommand({
    input: inputs.byId,
    description: 'Bring a deleted label back',
    action: 'label.manage',
    effect: 'write',
    ai: false,
    handler: async (ctx, i) => {
      const l = await labelRow(ctx, i.id, true);
      if (l.deletedAt) await ctx.db.update(label).set({ deletedAt: null }).where(eq(label.id, i.id));
      await new Publisher(ctx).label(i.id).flush();
      return { id: i.id };
    },
  }),
};
