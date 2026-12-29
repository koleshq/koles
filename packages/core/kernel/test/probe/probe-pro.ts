/**
 * Test-only paid module (ADR 0025): everything the bus must gate or let through — a person's commands, a query, an
 * `unlicensed` command, a job that goes on and one that destroys, a subscriber, undo, a seed. No real paid module is here.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { integer, pgSchema, text, uuid } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { defineCommand, defineModule, defineQuery, type CommandContext } from '../../src/index.ts';

const s = pgSchema('mod_probe_pro');
export const note = s.table('note', { id: uuid().primaryKey(), tenantId: uuid('tenant_id').notNull(), title: text().notNull(), hits: integer().notNull() });
type Note = typeof note.$inferSelect;

const register = (ctx: CommandContext, r: Note, deleted = false) => ctx.entity({ id: r.id, type: 'probe_pro.note', title: r.title, state: 'open', audience: null, data: { title: r.title, hits: r.hits }, deleted });
const Id = z.object({ id: z.uuid() });

export default defineModule({
  name: 'probe_pro',
  version: '0.0.1',
  title: 'Probe Pro',
  license: { feature: 'probe' },
  migrations: path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'pro-migrations'),
  entities: { note: { title: 'Note', edit: 'write' } },
  permissions: { roles: { owner: ['write'], member: ['write'], guest: [] } },
  events: { publishes: { 'probe_pro.note.poked': Id } },
  subscribes: { 'probe_pro.note.poked': (e) => [{ command: 'probe_pro.note.hit', input: { id: (e.payload as { id: string }).id } }] },
  jobs: {
    count: { schedule: '17 3 * * *', command: 'probe_pro.note.count' },
    retention: { schedule: '19 3 * * *', command: 'probe_pro.note.retain' },
  },
  onEnable: async (run) => void (await run('probe_pro.note.create', { title: 'seeded' })),
  commands: {
    'probe_pro.note.create': defineCommand({
      input: z.object({ id: z.uuid().optional(), title: z.string().min(1) }),
      description: 'create a note',
      action: 'write',
      effect: 'write',
      handler: async (ctx, i) => {
        const [r] = await ctx.db.insert(note).values({ id: i.id ?? randomUUID(), tenantId: ctx.tenantId, title: i.title, hits: 0 }).returning();
        register(ctx, r!);
        return { id: r!.id };
      },
    }),
    'probe_pro.note.delete': defineCommand({
      input: Id,
      description: 'delete a note',
      action: 'write',
      effect: 'destructive',
      target: (i) => i.id,
      handler: async (ctx, i) => {
        const [r] = await ctx.db.delete(note).where(eq(note.id, i.id)).returning();
        register(ctx, r!, true);
      },
    }),
    'probe_pro.note.erase': defineCommand({
      input: Id,
      description: 'erase a person’s note',
      action: 'write',
      effect: 'destructive',
      unlicensed: true,
      target: (i) => i.id,
      handler: async (ctx, i) => {
        const [r] = await ctx.db.delete(note).where(eq(note.id, i.id)).returning();
        register(ctx, r!, true);
      },
    }),
    'probe_pro.note.poke': defineCommand({ input: Id, description: 'emit an event', action: 'write', effect: 'write', handler: async (ctx, i) => ctx.emit('probe_pro.note.poked', { id: i.id }) }),
    'probe_pro.note.hit': defineCommand({
      input: Id,
      description: 'count a delivery',
      action: 'write',
      effect: 'write',
      sources: ['event'],
      handler: async (ctx, i) => {
        const [r] = await ctx.db.update(note).set({ hits: sql`${note.hits} + 1` }).where(eq(note.id, i.id)).returning();
        register(ctx, r!);
      },
    }),
    'probe_pro.note.count': defineCommand({ input: z.object({}), description: 'job: count', system: true, handler: async (ctx) => ({ notes: (await ctx.db.select().from(note)).length }) }),
    'probe_pro.note.retain': defineCommand({
      input: z.object({}),
      description: 'job: a retention rule, stopped without a license',
      system: true,
      handler: async (ctx) => {
        if (!ctx.licensed()) return { deleted: 0, stopped: true };
        const gone = await ctx.db.delete(note).where(eq(note.title, 'old')).returning();
        for (const r of gone) register(ctx, r, true);
        return { deleted: gone.length, stopped: false };
      },
    }),
  },
  queries: {
    'probe_pro.note.list': defineQuery({
      input: z.object({}),
      description: 'every note',
      action: '*',
      handler: async (ctx) => (await ctx.db.select().from(note)).map((r) => ({ id: r.id, title: r.title, hits: r.hits })),
    }),
  },
});
