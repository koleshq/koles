/**
 * Test-only module. Core tests exercise the kernel through it, so they do not depend on any product module —
 * which is what lets the "core + one module" build run the full core suite.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { pgSchema, uuid, text, boolean, integer } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { defineCommand, defineModule, defineQuery, type DomainEvent } from '../../src/index.ts';

const s = pgSchema('mod_probe');
export const item = s.table('item', { id: uuid().primaryKey(), tenantId: uuid('tenant_id').notNull(), title: text().notNull(), secret: boolean().notNull(), hits: integer().notNull() });

export default defineModule({
  name: 'probe',
  version: '0.0.1',
  title: 'Probe',
  migrations: path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'migrations'),
  entities: { item: { title: 'Item', edit: 'write' } }, // `edit`: files may be attached by whoever may write (no .update command here)
  permissions: { roles: { owner: ['write'], member: ['write'], guest: [] } },
  events: { publishes: { 'probe.item.poked': z.object({ id: z.uuid() }) } },
  // A job (ADR 0017 §1): a rare cron, so a test run never meets a real tick — tests call kernel.runJob / fireJob.
  jobs: { sweep: { schedule: '17 3 * * *', command: 'probe.item.sweep', input: { mark: 'swept' } } },
  commands: {
    'probe.item.create': defineCommand({
      input: z.object({ id: z.uuid().optional(), title: z.string().min(1), secret: z.boolean().default(false) }),
      description: 'create an item',
      action: 'write',
      effect: 'write',
      handler: async (ctx, i) => {
        const [r] = await ctx.db.insert(item).values({ id: i.id ?? randomUUID(), tenantId: ctx.tenantId, title: i.title, secret: i.secret, hits: 0 }).returning();
        ctx.entity({ id: r!.id, type: 'probe.item', title: r!.title, state: 'open', audience: r!.secret ? [ctx.actorId] : null, data: { title: r!.title, hits: 0 } });
        return { id: r!.id };
      },
    }),
    'probe.item.set_secret': defineCommand({
      input: z.object({ id: z.uuid(), secret: z.boolean() }),
      description: 'make an item private or public',
      action: 'write',
      effect: 'write',
      target: (i) => i.id,
      handler: async (ctx, i) => {
        const [r] = await ctx.db.update(item).set({ secret: i.secret }).where(eq(item.id, i.id)).returning();
        ctx.entity({ id: r!.id, type: 'probe.item', title: r!.title, state: 'open', audience: r!.secret ? [ctx.actorId] : null, data: { title: r!.title, hits: r!.hits } });
      },
    }),
    // update / delete / restore by the core's undo convention (`<module>.<type>.update|delete|restore`, ADR 0016 §4).
    // Deletion lives in the entity snapshot only — enough for a test module.
    'probe.item.update': defineCommand({
      input: z.object({ id: z.uuid(), title: z.string().min(1).optional() }),
      description: 'rename an item',
      action: 'write',
      effect: 'write',
      target: (i) => i.id,
      handler: async (ctx, i) => {
        const [r] = await ctx.db.update(item).set(i.title ? { title: i.title } : {}).where(eq(item.id, i.id)).returning();
        if (!r) throw new Error('item not found');
        ctx.entity({ id: r.id, type: 'probe.item', title: r.title, state: 'open', audience: r.secret ? [ctx.actorId] : null, data: { title: r.title, hits: r.hits } });
      },
    }),
    'probe.item.delete': defineCommand({
      input: z.object({ id: z.uuid() }),
      description: 'delete an item',
      action: 'write',
      effect: 'destructive',
      target: (i) => i.id,
      handler: async (ctx, i) => {
        const [r] = await ctx.db.select().from(item).where(eq(item.id, i.id));
        ctx.entity({ id: r!.id, type: 'probe.item', title: r!.title, state: 'open', audience: r!.secret ? [ctx.actorId] : null, data: { title: r!.title, hits: r!.hits }, deleted: true });
      },
    }),
    'probe.item.restore': defineCommand({
      input: z.object({ id: z.uuid() }),
      description: 'restore a deleted item',
      action: 'write',
      effect: 'write',
      ai: false,
      handler: async (ctx, i) => {
        const [r] = await ctx.db.select().from(item).where(eq(item.id, i.id));
        if (!r) throw new Error('item not found');
        ctx.entity({ id: r.id, type: 'probe.item', title: r.title, state: 'open', audience: r.secret ? [ctx.actorId] : null, data: { title: r.title, hits: r.hits } });
      },
    }),
    'probe.item.poke': defineCommand({
      input: z.object({ id: z.uuid() }),
      description: 'emit an event about an item',
      action: 'write',
      effect: 'write',
      target: (i) => i.id,
      handler: async (ctx, i) => ctx.emit('probe.item.poked', { id: i.id }),
    }),
    'probe.item.hit': defineCommand({
      input: z.object({ id: z.uuid() }),
      description: 'count a delivery',
      action: 'write',
      effect: 'write',
      ai: false,
      handler: async (ctx, i) => {
        const [r] = await ctx.db.update(item).set({ hits: sql`${item.hits} + 1` }).where(eq(item.id, i.id)).returning();
        ctx.entity({ id: r!.id, type: 'probe.item', title: r!.title, state: 'open', audience: r!.secret ? [ctx.actorId] : null, data: { title: r!.title, hits: r!.hits } });
      },
    }),
    /** Writes its own row, then breaks the contract in the core stage → the whole transaction must roll back. */
    'probe.item.write_then_fail': defineCommand({
      input: z.object({ id: z.uuid() }),
      description: 'atomicity check',
      action: 'write',
      effect: 'write',
      ai: false,
      handler: async (ctx, i) => {
        await ctx.db.insert(item).values({ id: i.id, tenantId: ctx.tenantId, title: 'doomed', secret: false, hits: 0 });
        ctx.entity({ id: i.id, type: 'tasks.task', title: 'foreign type', state: 'open', audience: null, data: {} });
      },
    }),
    /**
     * The job's system command: counts every item of the space (secret ones too — the system actor passes visibility)
     * and bumps `hits` of the items titled `sweep-me`; fails on purpose in a space holding an item titled `sweep-fail`.
     */
    'probe.item.sweep': defineCommand({
      input: z.object({ mark: z.string().min(1) }),
      description: 'job: sweep the items',
      system: true,
      handler: async (ctx, i) => {
        const all = await ctx.db.select().from(item);
        if (all.some((r) => r.title === 'sweep-fail')) throw new Error('sweep fails here on purpose');
        for (const r of all.filter((x) => x.title === 'sweep-me')) {
          const [u] = await ctx.db.update(item).set({ hits: sql`${item.hits} + 1` }).where(eq(item.id, r.id)).returning();
          ctx.entity({ id: u!.id, type: 'probe.item', title: u!.title, state: 'open', audience: u!.secret ? [ctx.actorId] : null, data: { title: u!.title, hits: u!.hits } });
        }
        const secret = all.find((r) => r.secret);
        return { mark: i.mark, items: all.length, role: ctx.role, can: ctx.can('write'), seesSecret: secret ? !!(await ctx.getEntity(secret.id)) : null };
      },
    }),
    /** What a command sees of its caller: role, `can`, and a member's time zone (ADR 0017 §2). */
    'probe.item.whoami': defineCommand({
      input: z.object({ accountId: z.string() }),
      description: 'role, can and a time zone',
      action: 'write',
      effect: 'write',
      ai: false,
      handler: async (ctx, i) => ({ role: ctx.role, canWrite: ctx.can('write'), canFly: ctx.can('fly'), timeZone: await ctx.timeZoneOf(i.accountId) }),
    }),
  },
  queries: {
    'probe.zone': defineQuery({ input: z.object({ accountId: z.string() }), description: 'a member time zone', handler: async (ctx, i) => ctx.timeZoneOf(i.accountId) }),
    'probe.item.count': defineQuery({ input: z.object({}), description: 'count items', action: '*', handler: async (ctx) => (await ctx.db.select().from(item)).length }),
  },
  subscribes: {
    'probe.item.poked': (e: DomainEvent<{ id: string }>) => [{ command: 'probe.item.hit', input: { id: e.payload.id } }],
  },
});
