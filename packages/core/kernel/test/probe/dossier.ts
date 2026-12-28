/**
 * Test-only module for field sensitivity classes and module groups (ADR 0014, ADR 0018 §5–6, K6): a `card` about a person
 * with fields of all three classes — `nickname` and `bio` public (searchable), `phone` personal, `salary` restricted — whose
 * class audiences are the person the card is about and the module's group `dossier.staff`; the group adds the action `pay`,
 * which no role holds. As in ADR 0014 (personal — the person and staff; restricted — the person, staff and the managers).
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { integer, pgSchema, text, uuid } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { defineCommand, defineModule, defineQuery, type CommandContext } from '../../src/index.ts';

const s = pgSchema('mod_dossier');
export const card = s.table('card', {
  id: uuid().primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  subjectId: uuid('subject_id').notNull(),
  nickname: text().notNull(),
  bio: text().notNull(),
  phone: text(),
  salary: integer(),
});
type Card = typeof card.$inferSelect;

export const STAFF_GROUP = 'dossier.staff';

/** The snapshot and its class audiences: the person themself and the staff group (managers would be added by the module). */
function register(ctx: CommandContext, r: Card, extra: { managers?: string[] } = {}) {
  const data: Record<string, unknown> = { nickname: r.nickname, bio: r.bio, subjectId: r.subjectId };
  if (r.phone !== null) data.phone = r.phone;
  if (r.salary !== null) data.salary = r.salary;
  ctx.entity({
    id: r.id,
    type: 'dossier.card',
    title: r.nickname,
    state: 'open',
    audience: null,
    data,
    classAudience: {
      personal: { accounts: [r.subjectId], groups: [STAFF_GROUP] },
      restricted: { accounts: [r.subjectId, ...(extra.managers ?? [])], groups: [STAFF_GROUP] },
    },
  });
}

export default defineModule({
  name: 'dossier',
  version: '0.0.1',
  title: 'Dossier',
  migrations: path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'dossier-migrations'),
  entities: {
    card: { title: 'Card', searchable: ['nickname', 'bio'], fields: { phone: 'personal', salary: 'restricted' }, edit: 'write', readAudit: 'pay' },
  },
  permissions: { roles: { owner: ['write'], member: ['write'], guest: [] }, groups: { staff: ['pay', 'write'] } },
  // A job (ADR 0017 §1) — the system actor writes a restricted field no class audience names it in (D61: not checked).
  jobs: { index: { schedule: '29 4 * * *', command: 'dossier.card.index', input: { bio: 'index-me' } } },
  events: {
    publishes: {
      'dossier.card.announced': z.object({ id: z.uuid(), nickname: z.string() }),
      'dossier.card.leaked': z.object({ id: z.uuid(), salary: z.number() }),
      'dossier.card.echoed': z.object({ id: z.uuid(), nickname: z.string(), bio: z.string() }),
    },
  },
  commands: {
    'dossier.card.create': defineCommand({
      input: z.object({
        id: z.uuid().optional(),
        subjectId: z.uuid(),
        nickname: z.string().min(1),
        bio: z.string().default(''),
        phone: z.string().optional(),
        salary: z.number().int().optional(),
        managers: z.array(z.uuid()).optional(),
      }),
      description: 'create a card about a person',
      action: 'write',
      effect: 'write',
      handler: async (ctx, i) => {
        const [r] = await ctx.db
          .insert(card)
          .values({ id: i.id ?? randomUUID(), tenantId: ctx.tenantId, subjectId: i.subjectId, nickname: i.nickname, bio: i.bio, phone: i.phone ?? null, salary: i.salary ?? null })
          .returning();
        register(ctx, r!, { managers: i.managers });
        return { id: r!.id };
      },
    }),
    'dossier.card.update': defineCommand({
      /** `salary` too: whoever may `write` reaches it here — only its class audience may change it (D61). */
      input: z.object({ id: z.uuid(), nickname: z.string().min(1).optional(), bio: z.string().optional(), phone: z.string().optional(), salary: z.number().int().optional() }),
      description: 'edit a card',
      action: 'write',
      effect: 'write',
      target: (i) => i.id,
      handler: async (ctx, i) => {
        const [r] = await ctx.db
          .update(card)
          .set({ ...(i.nickname ? { nickname: i.nickname } : {}), ...(i.bio !== undefined ? { bio: i.bio } : {}), ...(i.phone !== undefined ? { phone: i.phone } : {}), ...(i.salary !== undefined ? { salary: i.salary } : {}) })
          .where(eq(card.id, i.id))
          .returning();
        register(ctx, r!);
      },
    }),
    /** Only the staff group may: no role holds `pay` (ADR 0018 §6). */
    'dossier.card.pay': defineCommand({
      input: z.object({ id: z.uuid(), salary: z.number().int() }),
      description: 'set the salary of a card',
      action: 'pay',
      effect: 'write',
      ai: true,
      target: (i) => i.id,
      handler: async (ctx, i) => {
        const [r] = await ctx.db.update(card).set({ salary: i.salary }).where(eq(card.id, i.id)).returning();
        register(ctx, r!);
      },
    }),
    'dossier.card.index': defineCommand({
      input: z.object({ bio: z.string() }),
      description: 'job: raise the salary of the cards with this bio by 1',
      system: true,
      handler: async (ctx, i) => {
        const rows = await ctx.db.update(card).set({ salary: sql`coalesce(${card.salary}, 0) + 1` }).where(eq(card.bio, i.bio)).returning();
        for (const r of rows) register(ctx, r);
        return { cards: rows.length };
      },
    }),
    'dossier.card.can': defineCommand({
      input: z.object({}),
      description: 'what ctx.can answers',
      action: 'write',
      effect: 'write',
      ai: false,
      handler: async (ctx) => ({ pay: ctx.can('pay'), write: ctx.can('write'), fly: ctx.can('fly') }),
    }),
    /** What `ctx.getEntity` gives the actor of a card. */
    'dossier.card.peek': defineCommand({
      input: z.object({ id: z.uuid() }),
      description: 'read a card through the graph',
      action: 'write',
      effect: 'write',
      ai: false,
      handler: async (ctx, i) => (await ctx.getEntity(i.id))?.data ?? null,
    }),
    'dossier.card.announce': defineCommand({
      input: z.object({ id: z.uuid() }),
      description: 'a public event',
      action: 'write',
      effect: 'write',
      ai: false,
      handler: async (ctx, i) => {
        const [r] = await ctx.db.select().from(card).where(eq(card.id, i.id));
        ctx.emit('dossier.card.announced', { id: r!.id, nickname: r!.nickname });
      },
    }),
    /** Breaks the contract: a restricted field in an event payload → `emit` throws. */
    'dossier.card.leak': defineCommand({
      input: z.object({ id: z.uuid() }),
      description: 'an event with a restricted field',
      action: 'write',
      effect: 'write',
      ai: false,
      handler: async (ctx, i) => {
        const [r] = await ctx.db.select().from(card).where(eq(card.id, i.id));
        ctx.emit('dossier.card.leaked', { id: r!.id, salary: r!.salary ?? 0 });
      },
    }),
    /** Public fields as declared — the admin may make one of them non-public: it leaves the payload then. */
    'dossier.card.echo': defineCommand({
      input: z.object({ id: z.uuid() }),
      description: 'an event with public fields',
      action: 'write',
      effect: 'write',
      ai: false,
      handler: async (ctx, i) => {
        const [r] = await ctx.db.select().from(card).where(eq(card.id, i.id));
        ctx.emit('dossier.card.echoed', { id: r!.id, nickname: r!.nickname, bio: r!.bio });
      },
    }),
  },
  queries: {
    /** Cards as the module's rows (the core cuts the fields the caller may not read), flat and nested. */
    'dossier.cards': defineQuery({
      input: z.object({}),
      description: 'every card',
      action: '*',
      handler: async (ctx) => {
        const rows = await ctx.db.select().from(card);
        const flat = rows.map((r) => ({ id: r.id, nickname: r.nickname, bio: r.bio, phone: r.phone, salary: r.salary }));
        return { items: flat, byId: Object.fromEntries(rows.map((r) => [r.id, { id: r.id, data: { phone: r.phone, salary: r.salary, nickname: r.nickname } }])) };
      },
    }),
  },
});
