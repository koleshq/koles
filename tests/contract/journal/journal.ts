/**
 * journal — the second module of the contract test, a fixture and not a product module. It never reads the tables of tasks:
 * it learns about finished tasks only from the event `tasks.task.completed` and writes only through its own commands.
 * A private task never reaches the shared log.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { pgSchema, text, uuid } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { defineCommand, defineModule, defineQuery, type CommandContext, type DomainEvent } from '@koles/core';

export const PAGE = 'journal.page';

const page = pgSchema('mod_journal').table('page', {
  id: uuid().primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  kind: text().$type<'page' | 'log'>().notNull(),
  title: text().notNull(),
  body: text().notNull().default(''),
});

const publish = (ctx: CommandContext, r: typeof page.$inferSelect) =>
  ctx.entity({ id: r.id, type: PAGE, title: r.title, state: 'open', audience: null, data: { kind: r.kind, title: r.title, body: r.body } });

export default defineModule({
  name: 'journal',
  version: '0.1.0',
  title: 'Journal',
  migrations: path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'migrations'),
  entities: { page: { title: 'Page', searchable: ['title', 'body'] } },
  permissions: { roles: { owner: ['write'], member: ['write'], guest: [] } },
  commands: {
    'journal.page.create': defineCommand({
      input: z.object({ title: z.string().min(1) }),
      description: 'Create a page visible to the whole space',
      action: 'write',
      handler: async (ctx, i) => {
        const [row] = await ctx.db.insert(page).values({ id: randomUUID(), tenantId: ctx.tenantId, kind: 'page', title: i.title }).returning();
        publish(ctx, row!);
        return { id: row!.id };
      },
    }),
    'journal.log.append': defineCommand({
      input: z.object({ line: z.string() }),
      description: 'Append a line to the log of the space',
      action: 'write',
      ai: false,
      handler: async (ctx, i) => {
        const [prev] = await ctx.db.select().from(page).where(eq(page.kind, 'log'));
        const [row] = prev
          ? await ctx.db
              .update(page)
              // appended in SQL, not from the value read above: concurrent deliveries must not lose lines
              .set({ body: sql`${page.body} || E'\n' || ${i.line}` })
              .where(eq(page.id, prev.id))
              .returning()
          : await ctx.db.insert(page).values({ id: randomUUID(), tenantId: ctx.tenantId, kind: 'log', title: 'Log', body: i.line }).returning();
        publish(ctx, row!);
        return { id: row!.id };
      },
    }),
  },
  queries: {
    'journal.page.list': defineQuery({
      input: z.object({}),
      description: 'All pages of the space',
      handler: async (ctx) => (await ctx.db.select().from(page)).map((r) => ({ id: r.id, title: r.title })),
    }),
  },
  subscribes: {
    'tasks.task.completed': (e: DomainEvent<{ title: string; private: boolean }>) => (e.payload.private ? [] : [{ command: 'journal.log.append', input: { line: `✓ ${e.payload.title}` } }]),
  },
});
