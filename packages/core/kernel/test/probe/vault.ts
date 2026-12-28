/**
 * Test-only module for what must not be seen (ADR 0023): every name, text and value of it carries ZEBRA, so one search over
 * an answer tells whether anything leaked. Guests have nothing to do here; `vault.keepers` may open; one command and one
 * query are left without their `effect` / `action`, as in a module that knows nothing of tokens.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { pgSchema, text, uuid } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { defineCommand, defineModule, defineQuery } from '../../src/index.ts';

const s = pgSchema('mod_vault');
export const box = s.table('box', { id: uuid().primaryKey(), tenantId: uuid('tenant_id').notNull(), title: text().notNull() });

export default defineModule({
  name: 'vault',
  version: '0.0.1',
  title: 'ZEBRA vault',
  migrations: path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'vault-migrations'),
  entities: { zebrabox: { title: 'ZEBRA box', edit: 'write' }, zebrakey: { title: 'ZEBRA key', action: 'open' } },
  relations: { zebralink: { from: '*', to: '*', cardinality: 'many', title: 'ZEBRA link' } },
  permissions: { roles: { owner: ['write'], member: ['write'], guest: [] }, groups: { keepers: ['open'] } },
  commands: {
    'vault.zebrabox.create': defineCommand({
      input: z.object({ id: z.uuid().optional(), zebraTitle: z.string().min(3) }),
      description: 'ZEBRA: create a box',
      action: 'write',
      effect: 'write',
      handler: async (ctx, i) => {
        const id = i.id ?? randomUUID();
        await ctx.db.insert(box).values({ id, tenantId: ctx.tenantId, title: i.zebraTitle });
        ctx.entity({ id, type: 'vault.zebrabox', title: i.zebraTitle, state: 'open', audience: null, data: { zebraTitle: i.zebraTitle } });
        return { id };
      },
    }),
    'vault.zebrabox.open': defineCommand({ input: z.object({}), description: 'ZEBRA: open', action: 'open', effect: 'write', handler: async () => ({ zebra: true }) }),
    'vault.zebrabox.legacy': defineCommand({ input: z.object({}), description: 'ZEBRA: says nothing of its effect', action: 'write', handler: async () => ({ zebra: true }) }),
    'vault.zebrabox.undone': defineCommand({ input: z.object({}), description: 'ZEBRA: undo only', action: 'write', effect: 'write', sources: ['undo'], handler: async () => null }),
  },
  queries: {
    'vault.zebras': defineQuery({ input: z.object({}), description: 'ZEBRA: count', action: 'write', handler: async (ctx) => ({ zebras: (await ctx.db.select().from(box)).length }) }),
    'vault.zebraopen': defineQuery({ input: z.object({ zebraDoor: z.string() }), description: 'ZEBRA: keepers only', action: 'open', handler: async () => ({ zebra: 1 }) }),
    'vault.zebralegacy': defineQuery({ input: z.object({}), description: 'ZEBRA: says nothing of who may ask', handler: async () => ({ zebra: 1 }) }),
  },
});
