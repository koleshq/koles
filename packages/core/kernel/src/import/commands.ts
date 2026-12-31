/**
 * What an import writes through the bus (ADR 0027). Unlike the commands people use, these take the author and the time from the
 * other product, tell nobody (no inbox item, no unread mark, no event, so no push and no webhook) and leave alone whatever is
 * here already. Only the importer runs them: `source: 'import'`, which no request can claim.
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { as, CORE_ROLE } from '../db.ts';
import { BODY_MAX, EMOJI_KINDS_MAX, importMessages, MENTIONS_MAX } from '../discussion.ts';
import { importFile } from '../files.ts';
import { journalMember, type GraphWriter } from '../graph.ts';
import { KolesError } from '../kernel.ts';
import type { Role } from '../manifest.ts';
import { NAME_MAX, plainName, type CoreCommandContext, type CoreCommandDef } from '../spaces.ts';
import { isSystemEmail } from '../system.ts';

const def = <I extends z.ZodType>(d: CoreCommandDef<I>) => d;
const MANAGERS: readonly Role[] = ['owner', 'admin'];
const importer = { scope: 'space', roles: MANAGERS, effect: 'admin', token: false } as const;

export const ImportSource = z.string().regex(/^(?:slack|linear|demo):[\w-]{1,80}$/);
const ExternalId = z.string().min(1).max(300);
export const PEOPLE_BATCH = 200;
export const MESSAGES_BATCH = 100;

const ImportedMessage = z.object({
  id: z.uuid(),
  parentId: z.uuid().nullable().default(null),
  /** Null — an author without an account here: `authorName` says who. */
  authorId: z.uuid().nullable(),
  authorName: z.string().min(1).max(NAME_MAX).nullable().default(null),
  body: z.string().max(BODY_MAX),
  mentions: z.array(z.uuid()).max(MENTIONS_MAX).default([]),
  createdAt: z.iso.datetime(),
  editedAt: z.iso.datetime().nullable().default(null),
  reactions: z.array(z.object({ emoji: z.string().min(1).max(32).regex(/^\S+$/), accountIds: z.array(z.uuid()).min(1) })).max(EMOJI_KINDS_MAX).default([]),
});
export type ImportedMessage = z.input<typeof ImportedMessage>;

function graphOf(ctx: CoreCommandContext): GraphWriter {
  if (ctx.source !== 'import') throw new KolesError('forbidden', 'only an import runs this');
  const w = (ctx as CoreCommandContext & { graph: GraphWriter }).graph;
  // An import puts back conversations its own runner may not read: objects have to exist, not to be seen by them.
  w.system = true;
  return w;
}

export const IMPORT_COMMANDS: Record<string, CoreCommandDef> = {
  'core.import.people': def({
    ...importer,
    description: 'People of another product: matched by email, made members of this space, with a new account where there is none.',
    input: z.object({
      source: ImportSource,
      people: z.array(z.object({ externalId: ExternalId, email: z.email().max(320), name: z.string().max(400), role: z.enum(['member', 'guest']) })).min(1).max(PEOPLE_BATCH),
    }),
    audit: (i) => ({ source: i.source, people: i.people.length }),
    handler: async (ctx, i) => {
      const w = graphOf(ctx);
      const { tx } = ctx;
      await as(tx, CORE_ROLE);
      const kind = (await tx.query(`select kind from core.tenant where id = $1`, [ctx.tenantId])).rows[0]?.kind as string | undefined;
      if (kind !== 'team') throw new KolesError('conflict', 'people are imported into a team space');
      const out: Array<{ externalId: string; accountId: string; created: boolean; joined: boolean }> = [];
      for (const p of i.people) {
        const email = p.email.trim().toLowerCase();
        if (isSystemEmail(email)) continue;
        let id = (await tx.query(`select id from core.account where lower(email) = $1 and kind = 'person'`, [email])).rows[0]?.id as string | undefined;
        const created = !id;
        // No letter and no way in but the emailed code: whoever owns the address signs in, as with an invite.
        if (!id) await tx.query(`insert into core.account (id, email, name) values ($1, $2, $3)`, [(id = randomUUID()), email, plainName(p.name).slice(0, NAME_MAX) || email.split('@')[0]]);
        const joined = !!(await tx.query(`insert into core.membership (tenant_id, account_id, role) values ($1, $2, $3) on conflict do nothing`, [ctx.tenantId, id, p.role])).rowCount;
        if (joined) await journalMember(w, id, p.role, null);
        await as(tx, CORE_ROLE);
        await tx.query(`insert into core.import_map (tenant_id, source, external_id, entity_id) values ($1, $2, $3, $4) on conflict do nothing`, [ctx.tenantId, i.source, p.externalId, id]);
        out.push({ externalId: p.externalId, accountId: id, created, joined });
      }
      if (out.some((p) => p.joined)) await tx.query(`select pg_notify('koles_tenant', $1)`, [ctx.tenantId]);
      return { people: out };
    },
  }),

  'core.import.messages': def({
    ...importer,
    description: 'Messages of another product into one conversation or object, with their authors and times.',
    input: z.object({ source: ImportSource, discussionId: z.uuid().optional(), subjectId: z.uuid().optional(), messages: z.array(ImportedMessage).min(1).max(MESSAGES_BATCH) }),
    audit: ({ messages, ...rest }) => ({ ...rest, messages: messages.length }),
    handler: async (ctx, i) => importMessages({ w: graphOf(ctx), role: ctx.role, source: 'import' }, i),
  }),

  'core.import.file': def({
    ...importer,
    description: 'A file of another product, attached to an imported message or object.',
    input: z.object({
      source: ImportSource,
      externalId: ExternalId,
      id: z.uuid(),
      parentId: z.uuid(),
      ownerId: z.uuid().nullable(),
      name: z.string().min(1).max(255),
      mime: z.string().min(3).max(255),
      size: z.number().int().nonnegative(),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      tempKey: z.string().regex(/^tmp\/[0-9a-f-]{36}$/),
      createdAt: z.iso.datetime(),
    }),
    handler: async (ctx, { source, externalId, ...file }) => {
      graphOf(ctx);
      await as(ctx.tx, CORE_ROLE);
      await ctx.tx.query(`insert into core.import_map (tenant_id, source, external_id, entity_id) values ($1, $2, $3, $4)`, [ctx.tenantId, source, externalId, file.id]);
      return importFile(ctx, file);
    },
  }),

  'core.import.map': def({
    ...importer,
    description: 'Which object here stands for an object of another product.',
    input: z.object({ source: ImportSource, items: z.array(z.object({ externalId: ExternalId, entityId: z.uuid() })).min(1).max(500) }),
    audit: (i) => ({ source: i.source, items: i.items.length }),
    handler: async (ctx, i) => {
      graphOf(ctx);
      await as(ctx.tx, CORE_ROLE);
      for (const x of i.items) await ctx.tx.query(`insert into core.import_map (tenant_id, source, external_id, entity_id) values ($1, $2, $3, $4) on conflict do nothing`, [ctx.tenantId, i.source, x.externalId, x.entityId]);
      return { items: i.items.length };
    },
  }),
};
